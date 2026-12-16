//! Автоподбор параметров запуска под железо: слои на GPU, размер контекста, потоки,
//! а также рекомендация квантования для модели заданного размера.
//! Все функции чистые, поэтому правила проверяются юнит-тестами.

use serde::Serialize;

use crate::gguf::GgufInfo;

/// Видеопамять, которую оставляем рабочему столу и драйверу.
const RESERVE_VRAM_MB: u64 = 1024;
/// Буферы вычислений llama.cpp сверх весов и KV-кэша.
const COMPUTE_MB: u64 = 512;
/// Память, которую оставляем системе при расчёте RAM.
const RESERVE_RAM_MB: u64 = 2048;
const CTX_CANDIDATES: [u32; 4] = [16384, 8192, 4096, 2048];

#[derive(Clone, Debug)]
pub struct Hw {
    pub ram_mb: u64,
    pub vram_mb: Option<u64>,
    pub threads: usize,
}

#[derive(Clone, Debug)]
pub struct ModelFacts {
    pub size_mb: u64,
    pub n_layers: u32,
    pub ctx_train: u32,
    /// Байт KV-кэша (q8_0) на один токен контекста.
    pub kv_bytes_per_token: u64,
}

impl ModelFacts {
    pub fn from_gguf(i: &GgufInfo) -> Self {
        let layers = i.n_layers.unwrap_or(32).max(1);
        let n_head = i.n_head.unwrap_or(32).max(1);
        let n_kv = i.n_head_kv.unwrap_or(n_head).max(1);
        let n_embd = i.n_embd.unwrap_or(4096);
        let head_dim = (n_embd / n_head).max(1);
        // K и V, q8_0 занимает ~1.0625 байта на элемент.
        let kv = 2.0 * layers as f64 * n_kv as f64 * head_dim as f64 * 1.0625;
        ModelFacts {
            size_mb: i.file_size / (1024 * 1024),
            n_layers: layers,
            ctx_train: i.ctx_train.unwrap_or(4096),
            kv_bytes_per_token: kv.ceil() as u64,
        }
    }
    fn kv_mb(&self, ctx: u32) -> u64 {
        (self.kv_bytes_per_token * ctx as u64).div_ceil(1024 * 1024)
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Plan {
    /// Сколько слоёв отдать GPU (99 — все).
    pub n_gpu_layers: i32,
    pub ctx_size: u32,
    pub threads: u32,
    pub flash_attn: bool,
    pub kv_type: String,
    pub full_offload: bool,
    /// false — модель не поместится даже с выгрузкой в RAM.
    pub fits: bool,
    pub explanation: String,
    pub warnings: Vec<String>,
}

fn gb(mb: u64) -> String {
    format!("{:.1} ГБ", mb as f64 / 1024.0)
}

pub fn plan(hw: &Hw, m: &ModelFacts) -> Plan {
    // SMT даёт мало для генерации: берём число физических ядер (половина потоков).
    let threads = ((hw.threads / 2).max(1)).min(16) as u32;
    let ctx_cap = m.ctx_train.clamp(2048, 16384);
    let candidates: Vec<u32> = CTX_CANDIDATES.iter().copied().filter(|c| *c <= ctx_cap).collect();
    let candidates = if candidates.is_empty() { vec![2048] } else { candidates };
    let min_ctx = *candidates.last().unwrap();

    let mut warnings = Vec::new();

    if let Some(vram) = hw.vram_mb.filter(|v| *v > RESERVE_VRAM_MB + COMPUTE_MB) {
        let budget = vram - RESERVE_VRAM_MB;

        // 1. Всё на GPU с максимально возможным контекстом.
        for &ctx in &candidates {
            if m.size_mb + m.kv_mb(ctx) + COMPUTE_MB <= budget {
                return Plan {
                    n_gpu_layers: 99,
                    ctx_size: ctx,
                    threads,
                    flash_attn: true,
                    kv_type: "q8_0".into(),
                    full_offload: true,
                    fits: true,
                    explanation: format!(
                        "Модель ({}) и KV-кэш на {} токенов целиком помещаются в видеопамять: {} из {} (остальное оставлено системе). Все слои на GPU.",
                        gb(m.size_mb), ctx, gb(budget), gb(vram)
                    ),
                    warnings,
                };
            }
        }

        // 2. Частичная выгрузка: часть слоёв остаётся на CPU.
        let ctx = min_ctx.min(4096);
        let per_layer = m.size_mb as f64 / m.n_layers as f64;
        let kv_per_layer = m.kv_mb(ctx) as f64 / m.n_layers as f64;
        let gpu_layers = (((budget.saturating_sub(COMPUTE_MB)) as f64) / (per_layer + kv_per_layer)).floor() as i64;
        let gpu_layers = gpu_layers.clamp(0, m.n_layers as i64 - 1) as u32;

        if gpu_layers > 0 {
            let cpu_mb = (per_layer * (m.n_layers - gpu_layers) as f64) as u64
                + (kv_per_layer * (m.n_layers - gpu_layers) as f64) as u64;
            let fits = cpu_mb + RESERVE_RAM_MB <= hw.ram_mb * 85 / 100;
            if !fits {
                warnings.push(format!(
                    "На CPU останется около {}, а свободной RAM {}: модель не поместится. Выбери модель меньше или другое квантование.",
                    gb(cpu_mb), gb(hw.ram_mb)
                ));
            }
            warnings.push("Часть слоёв на CPU: генерация будет заметно медленнее, чем при полной выгрузке на GPU.".into());
            return Plan {
                n_gpu_layers: gpu_layers as i32,
                ctx_size: ctx,
                threads,
                flash_attn: true,
                kv_type: "q8_0".into(),
                full_offload: false,
                fits,
                explanation: format!(
                    "Модель ({}) не помещается в {} видеопамяти целиком. На GPU {} из {} слоёв, контекст уменьшен до {}.",
                    gb(m.size_mb), gb(budget), gpu_layers, m.n_layers, ctx
                ),
                warnings,
            };
        }
        warnings.push("Видеопамяти слишком мало для этой модели, она будет работать только на CPU.".into());
    } else if hw.vram_mb.is_none() {
        warnings.push("NVIDIA GPU не найдена: генерация пойдёт на процессоре и будет медленной.".into());
    }

    // 3. Только CPU.
    let ctx = min_ctx.min(4096);
    let need = m.size_mb + m.kv_mb(ctx) + RESERVE_RAM_MB;
    let fits = need <= hw.ram_mb * 85 / 100;
    if !fits {
        warnings.push(format!(
            "Для запуска нужно около {} RAM, доступно {}. Выбери модель меньше.",
            gb(need), gb(hw.ram_mb)
        ));
    }
    Plan {
        n_gpu_layers: 0,
        ctx_size: ctx,
        threads,
        flash_attn: false,
        kv_type: "f16".into(),
        full_offload: false,
        fits,
        explanation: format!("Запуск на процессоре: {} потоков, контекст {}.", threads, ctx),
        warnings,
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct QuantAdvice {
    pub quant: String,
    pub approx_size_mb: u64,
    pub note: String,
}

/// Подбирает самое качественное квантование, которое целиком помещается в видеопамять.
/// `params_b` — число параметров модели в миллиардах.
pub fn recommend_quant(hw: &Hw, params_b: f64) -> QuantAdvice {
    // Приблизительный размер файла в ГБ на миллиард параметров.
    const TABLE: [(&str, f64); 5] = [("Q8_0", 1.06), ("Q6_K", 0.82), ("Q5_K_M", 0.71), ("Q4_K_M", 0.60), ("Q3_K_M", 0.49)];
    let size = |f: f64| (params_b * f * 1024.0) as u64;
    // Запас под KV-кэш на 4096 токенов и буферы.
    let overhead = 1024;

    if let Some(vram) = hw.vram_mb.filter(|v| *v > RESERVE_VRAM_MB) {
        let budget = vram - RESERVE_VRAM_MB;
        for (name, f) in TABLE {
            if size(f) + overhead <= budget {
                return QuantAdvice {
                    quant: name.into(),
                    approx_size_mb: size(f),
                    note: format!("{} помещается в видеопамять целиком.", name),
                };
            }
        }
    }
    // В VRAM ничего не влезло: Q4_K_M — минимум по качеству, остальное уйдёт в RAM.
    let q4 = size(0.60);
    if q4 + RESERVE_RAM_MB <= hw.ram_mb * 85 / 100 {
        QuantAdvice {
            quant: "Q4_K_M".into(),
            approx_size_mb: q4,
            note: "В видеопамять целиком не помещается, часть слоёв будет на CPU (медленнее).".into(),
        }
    } else {
        QuantAdvice {
            quant: "Q3_K_M".into(),
            approx_size_mb: size(0.49),
            note: "Даже Q4_K_M не помещается в RAM с запасом. Q3_K_M ухудшает качество, лучше выбрать модель поменьше.".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Qwen3-8B Q4_K_M: 36 слоёв, 8 KV-голов, 32 головы, embd 4096, ~4.7 ГБ.
    fn qwen3_8b() -> ModelFacts {
        ModelFacts::from_gguf(&GgufInfo {
            arch: "qwen3".into(),
            n_layers: Some(36),
            ctx_train: Some(40960),
            n_embd: Some(4096),
            n_head: Some(32),
            n_head_kv: Some(8),
            file_size: 4800 * 1024 * 1024,
        })
    }
    fn facts(size_mb: u64, layers: u32) -> ModelFacts {
        ModelFacts { size_mb, n_layers: layers, ctx_train: 32768, kv_bytes_per_token: 120_000 }
    }
    fn hw(ram_gb: u64, vram_gb: Option<u64>, threads: usize) -> Hw {
        Hw { ram_mb: ram_gb * 1024, vram_mb: vram_gb.map(|g| g * 1024), threads }
    }

    #[test]
    fn rtx3070ti_8gb_runs_8b_q4_fully_on_gpu() {
        let p = plan(&hw(16, Some(8), 16), &qwen3_8b());
        assert!(p.full_offload && p.fits);
        assert_eq!(p.n_gpu_layers, 99);
        assert!(p.ctx_size >= 8192, "ctx={}", p.ctx_size);
        assert_eq!(p.threads, 8);
        assert!(p.flash_attn);
    }

    #[test]
    fn rtx3070ti_8gb_14b_q4_is_partial() {
        let p = plan(&hw(16, Some(8), 16), &facts(9000, 40));
        assert!(!p.full_offload);
        assert!(p.n_gpu_layers > 0 && p.n_gpu_layers < 40, "ngl={}", p.n_gpu_layers);
        assert!(p.fits);
        assert!(p.ctx_size <= 4096);
        assert!(!p.warnings.is_empty());
    }

    #[test]
    fn huge_model_does_not_fit_16gb_ram() {
        // 32B Q4 ≈ 19 ГБ при 8 ГБ VRAM и 16 ГБ RAM
        let p = plan(&hw(16, Some(8), 16), &facts(19_500, 64));
        assert!(!p.fits);
        assert!(p.warnings.iter().any(|w| w.contains("не поместится")));
    }

    #[test]
    fn small_gpu_4gb_offloads_partially() {
        let p = plan(&hw(16, Some(4), 12), &facts(4800, 36));
        assert!(!p.full_offload);
        assert!(p.n_gpu_layers > 0 && p.n_gpu_layers < 36);
        assert!(p.fits);
    }

    #[test]
    fn no_gpu_uses_cpu_only() {
        let p = plan(&hw(16, None, 16), &facts(4800, 36));
        assert_eq!(p.n_gpu_layers, 0);
        assert!(!p.flash_attn);
        assert!(p.fits);
        assert!(p.warnings.iter().any(|w| w.contains("NVIDIA")));
    }

    #[test]
    fn no_gpu_small_ram_does_not_fit() {
        let p = plan(&hw(8, None, 8), &facts(8000, 36));
        assert!(!p.fits);
    }

    #[test]
    fn big_gpu_24gb_runs_32b_q4_fully() {
        let p = plan(&hw(32, Some(24), 24), &facts(19_500, 64));
        assert!(p.full_offload, "ngl={} ctx={}", p.n_gpu_layers, p.ctx_size);
    }

    #[test]
    fn tiny_context_model_is_clamped() {
        let mut m = facts(500, 12);
        m.ctx_train = 1024;
        let p = plan(&hw(16, Some(8), 16), &m);
        assert_eq!(p.ctx_size, 2048);
    }

    #[test]
    fn single_thread_cpu_gets_one_thread() {
        let p = plan(&hw(8, None, 1), &facts(1000, 24));
        assert_eq!(p.threads, 1);
    }

    #[test]
    fn quant_for_8gb_card() {
        let h = hw(16, Some(8), 16);
        assert_eq!(recommend_quant(&h, 8.0).quant, "Q5_K_M"); // 8B: Q8/Q6 не влезают с запасом, Q5 влезает
        assert_eq!(recommend_quant(&h, 14.0).quant, "Q4_K_M"); // 14B: только частично
        assert_eq!(recommend_quant(&h, 3.0).quant, "Q8_0");
    }

    #[test]
    fn quant_falls_back_when_ram_is_tiny() {
        let h = hw(8, None, 8);
        assert_eq!(recommend_quant(&h, 14.0).quant, "Q3_K_M");
        assert_eq!(recommend_quant(&h, 3.0).quant, "Q4_K_M");
    }

    #[test]
    fn kv_estimate_for_qwen3_8b_is_reasonable() {
        // 2 * 36 слоёв * 8 KV-голов * 128 * 1.0625 ≈ 78 КБ на токен
        let m = qwen3_8b();
        assert!((70_000..90_000).contains(&m.kv_bytes_per_token), "{}", m.kv_bytes_per_token);
    }
}
