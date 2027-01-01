//! 对一条 sRGB 像素带做一次遍历，返回 Python 生成标签所需的统计量。

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use rayon::prelude::*;
use std::f32::consts::PI;

const HUES: [f32; 8] = [8., 40., 83., 114., 170., 224., 284., 320.];
const WARMTH: [(f64, f64); 14] = [
    (0., 0.45),
    (30., 1.),
    (60., 1.),
    (90., 0.9),
    (110., 0.5),
    (123., 0.12),
    (140., 0.),
    (165., -0.35),
    (195., -0.8),
    (240., -1.),
    (270., -1.),
    (305., -0.35),
    (330., 0.),
    (360., 0.45),
];

#[derive(Default)]
struct Totals {
    light_sum: f64,
    bright: u64,
    dark: u64,
    whites: u64,
    warm: f64,
    cool: f64,
    colors: [u64; 11],
}

impl Totals {
    fn merge(mut self, other: Self) -> Self {
        self.light_sum += other.light_sum;
        self.bright += other.bright;
        self.dark += other.dark;
        self.whites += other.whites;
        self.warm += other.warm;
        self.cool += other.cool;
        for (count, extra) in self.colors.iter_mut().zip(other.colors) {
            *count += extra;
        }
        self
    }

    fn add_brightness(&mut self, r: f32, g: f32, b: f32) {
        let y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
        let level = if y > 216. / 24389. {
            116. * y.cbrt() - 16.
        } else {
            (24389. / 27.) * y
        };
        self.light_sum += f64::from(level);
        self.bright += u64::from(level >= 80.);
        self.dark += u64::from(level < 35.);
        self.whites += u64::from(level >= 90.);
    }

    fn add_warmth(&mut self, hue: f32, chroma: f32) {
        let hue = f64::from(hue);
        let right = WARMTH
            .partition_point(|&(angle, _)| angle <= hue)
            .min(WARMTH.len() - 1);
        let (start, from) = WARMTH[right - 1];
        let (end, to) = WARMTH[right];
        let direction = from + (hue - start) * ((to - from) / (end - start));
        let weight = ((chroma - 0.012) / 0.083).clamp(0., 1.);
        let vote = direction * f64::from(weight);
        self.warm += vote.max(0.);
        self.cool += (-vote).max(0.);
    }

    fn add_color(&mut self, light: f32, chroma: f32, hue: f32) {
        let threshold = (0.055 * light).clamp(0.003, 0.024);
        let index = if chroma >= threshold {
            // 0° 到 8° 与 320° 到 360° 同属品红。
            (HUES.partition_point(|&angle| angle <= hue) + 7) % 8
        } else if light < 0.25 {
            8
        } else if light >= 0.89 {
            10
        } else {
            9
        };
        self.colors[index] += 1;
    }
}

fn measure_chunk(
    pixels: &[u8],
    linear: &[f32; 256],
    brightness: bool,
    warmth: bool,
    color: bool,
) -> Totals {
    let mut totals = Totals::default();
    for rgb in pixels.chunks_exact(3) {
        let r = linear[rgb[0] as usize];
        let g = linear[rgb[1] as usize];
        let b = linear[rgb[2] as usize];
        if brightness {
            totals.add_brightness(r, g, b);
        }
        if !warmth && !color {
            continue;
        }

        // 与 NumPy 版本相同，线性 sRGB 到 OKLCH 的中间值使用 float32。
        let l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
        let m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
        let s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
        let a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
        let b = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
        let chroma = a.hypot(b);
        // np.degrees 对 float32 先以单精度计算换算系数。to_degrees 的舍入不同，
        // 会把恰好位于 224° 的颜色划入前一个区间。
        let hue = (b.atan2(a) * (180. / PI)).rem_euclid(360.);
        if warmth {
            totals.add_warmth(hue, chroma);
        }
        if color {
            let light = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
            totals.add_color(light, chroma, hue);
        }
    }
    totals
}

#[pyfunction]
fn measure(
    py: Python<'_>,
    pixels: &[u8],
    linear: [f32; 256],
    brightness: bool,
    warmth: bool,
    color: bool,
) -> PyResult<((f64, u64, u64, u64), (f64, f64), [u64; 11])> {
    if pixels.len() % 3 != 0 {
        return Err(PyValueError::new_err("RGB 像素数据不完整"));
    }
    let totals = py.detach(|| {
        pixels
            .par_chunks(3 * 16_384)
            .map(|chunk| measure_chunk(chunk, &linear, brightness, warmth, color))
            .reduce(Totals::default, Totals::merge)
    });
    Ok((
        (totals.light_sum, totals.bright, totals.dark, totals.whites),
        (totals.warm, totals.cool),
        totals.colors,
    ))
}

#[pymodule]
fn _photo_metrics(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(measure, module)?)
}
