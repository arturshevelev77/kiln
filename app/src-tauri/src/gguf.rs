//! Минимальный читатель метаданных GGUF: число слоёв, обучающий контекст,
//! размеры внимания (для оценки KV-кэша). Тензоры не читаются.

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct GgufInfo {
    pub arch: String,
    pub n_layers: Option<u32>,
    pub ctx_train: Option<u32>,
    pub n_embd: Option<u32>,
    pub n_head: Option<u32>,
    pub n_head_kv: Option<u32>,
    pub file_size: u64,
}

enum Value {
    Uint(u64),
    Str(String),
    Other,
}

fn rd<const N: usize, R: Read>(r: &mut R) -> Result<[u8; N], String> {
    let mut b = [0u8; N];
    r.read_exact(&mut b).map_err(|e| format!("GGUF: обрыв файла ({e})"))?;
    Ok(b)
}
fn u32_<R: Read>(r: &mut R) -> Result<u32, String> {
    Ok(u32::from_le_bytes(rd::<4, _>(r)?))
}
fn u64_<R: Read>(r: &mut R) -> Result<u64, String> {
    Ok(u64::from_le_bytes(rd::<8, _>(r)?))
}
fn string<R: Read>(r: &mut R) -> Result<String, String> {
    let len = u64_(r)?;
    if len > 1 << 24 {
        return Err("GGUF: слишком длинная строка, файл повреждён".into());
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn scalar_size(ty: u32) -> Option<i64> {
    match ty {
        0 | 1 | 7 => Some(1),
        2 | 3 => Some(2),
        4 | 5 | 6 => Some(4),
        10 | 11 | 12 => Some(8),
        _ => None,
    }
}

fn value<R: Read + Seek>(r: &mut R, ty: u32) -> Result<Value, String> {
    Ok(match ty {
        0 => Value::Uint(rd::<1, _>(r)?[0] as u64),
        2 => Value::Uint(u16::from_le_bytes(rd::<2, _>(r)?) as u64),
        4 => Value::Uint(u32_(r)? as u64),
        10 => Value::Uint(u64_(r)?),
        1 | 3 | 5 | 6 | 7 | 11 | 12 => {
            r.seek(SeekFrom::Current(scalar_size(ty).unwrap_or(0))).map_err(|e| e.to_string())?;
            Value::Other
        }
        8 => Value::Str(string(r)?),
        9 => {
            let elem = u32_(r)?;
            let len = u64_(r)?;
            if let Some(sz) = scalar_size(elem) {
                // Числовой массив: берём первый элемент (head_count_kv бывает массивом), остальное пропускаем.
                let first = if len > 0 { Some(value(r, elem)?) } else { None };
                let skipped = (len.saturating_sub(1)) as i64 * sz;
                r.seek(SeekFrom::Current(skipped)).map_err(|e| e.to_string())?;
                match first {
                    Some(Value::Uint(v)) => Value::Uint(v),
                    _ => Value::Other,
                }
            } else {
                for _ in 0..len {
                    value(r, elem)?;
                }
                Value::Other
            }
        }
        other => return Err(format!("GGUF: неизвестный тип значения {other}")),
    })
}

pub fn read_info(path: &Path) -> Result<GgufInfo, String> {
    let file_size = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    let mut r = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
    if &rd::<4, _>(&mut r)? != b"GGUF" {
        return Err("Это не GGUF-файл".into());
    }
    let version = u32_(&mut r)?;
    if !(2..=3).contains(&version) {
        return Err(format!("Неподдерживаемая версия GGUF: {version}"));
    }
    let _tensors = u64_(&mut r)?;
    let kv_count = u64_(&mut r)?;

    let mut info = GgufInfo { file_size, ..Default::default() };
    for _ in 0..kv_count {
        let key = string(&mut r)?;
        let ty = u32_(&mut r)?;
        let v = value(&mut r, ty)?;
        match (key.as_str(), v) {
            ("general.architecture", Value::Str(s)) => info.arch = s,
            (k, Value::Uint(n)) => {
                let n = n as u32;
                if k.ends_with(".block_count") {
                    info.n_layers.get_or_insert(n);
                } else if k.ends_with(".context_length") {
                    info.ctx_train.get_or_insert(n);
                } else if k.ends_with(".embedding_length") {
                    info.n_embd.get_or_insert(n);
                } else if k.ends_with(".attention.head_count") {
                    info.n_head.get_or_insert(n);
                } else if k.ends_with(".attention.head_count_kv") {
                    info.n_head_kv.get_or_insert(n);
                }
            }
            _ => {}
        }
        // Нужные ключи идут до огромного словаря токенизатора: дальше читать незачем.
        if key.starts_with("tokenizer.") && info.n_layers.is_some() && info.n_embd.is_some() {
            break;
        }
    }
    if info.n_layers.is_none() {
        return Err("В GGUF нет числа слоёв (block_count)".into());
    }
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_gguf() {
        let p = std::env::temp_dir().join(format!("kiln-notgguf-{}.gguf", std::process::id()));
        std::fs::write(&p, b"hello world, not gguf").unwrap();
        assert!(read_info(&p).is_err());
        let _ = std::fs::remove_file(p);
    }

    /// Работает только на машине, где лежит реальная модель.
    #[test]
    fn reads_real_qwen3_if_present() {
        let home = std::env::var("HOME").unwrap_or_default();
        let p = Path::new(&home).join("models/Qwen3-8B-Q4_K_M.gguf");
        if !p.exists() {
            return;
        }
        let i = read_info(&p).unwrap();
        assert_eq!(i.arch, "qwen3");
        assert_eq!(i.n_layers, Some(36));
        assert!(i.n_head_kv.is_some() && i.n_head.is_some() && i.n_embd.is_some());
    }
}
