//! Fast lossy WebP (VP8, `method = 0`, `WEBP_PRESET_TEXT`) via static BSD-3 `libwebp`.
//!
//! Used for non-palette moving rectangles when the client advertises `webp=1`:
//! roughly half the wire size of moving JPEG at equal-or-higher Y-SSIM, at ~1.7 ms
//! parallel host encode and browser-native `image/webp` decode.

#[cfg(not(all(target_os = "windows", target_env = "gnu")))]
mod imp {
    use std::ffi::c_void;
    use std::mem::MaybeUninit;

    use libwebp_sys as sys;

    pub const AVAILABLE: bool = true;

    /// Encode a BGRA rectangle (`w x h`, row stride `stride` bytes) as lossy VP8 WebP
    /// tuned for screen/UI motion (`method = 0`, single-threaded per chunk since peek
    /// parallelizes across chunks via rayon).
    pub fn encode_bgra(bgra: &[u8], w: usize, h: usize, stride: usize, quality: f32) -> Option<Vec<u8>> {
        if w == 0 || h == 0 || stride < w * 4 || bgra.len() < (h - 1) * stride + w * 4 {
            return None;
        }
        unsafe {
            let mut cfg = MaybeUninit::<sys::WebPConfig>::zeroed();
            if sys::WebPConfigPreset(cfg.as_mut_ptr(), sys::WEBP_PRESET_TEXT, quality) == 0 {
                return None;
            }
            let mut cfg = cfg.assume_init();
            cfg.method = 0;
            cfg.thread_level = 0;
            cfg.sns_strength = 30;
            cfg.filter_strength = 25;
            if sys::WebPValidateConfig(&cfg) == 0 {
                return None;
            }

            let mut pic = MaybeUninit::<sys::WebPPicture>::zeroed();
            if sys::WebPPictureInit(pic.as_mut_ptr()) == 0 {
                return None;
            }
            let mut pic = pic.assume_init();
            pic.width = w as i32;
            pic.height = h as i32;
            pic.use_argb = 0;

            if sys::WebPPictureImportBGRX(&mut pic, bgra.as_ptr(), stride as i32) == 0 {
                sys::WebPPictureFree(&mut pic);
                return None;
            }

            let mut writer = MaybeUninit::<sys::WebPMemoryWriter>::zeroed();
            sys::WebPMemoryWriterInit(writer.as_mut_ptr());
            let mut writer = writer.assume_init();
            extern "C" fn mem_write(data: *const u8, data_size: usize, picture: *const sys::WebPPicture) -> i32 {
                unsafe { sys::WebPMemoryWrite(data, data_size, picture) }
            }
            pic.writer = Some(mem_write);
            pic.custom_ptr = (&mut writer as *mut sys::WebPMemoryWriter).cast::<c_void>();

            let ok = sys::WebPEncode(&cfg, &mut pic);
            sys::WebPPictureFree(&mut pic);
            if ok == 0 || writer.mem.is_null() {
                sys::WebPMemoryWriterClear(&mut writer);
                return None;
            }
            let out = std::slice::from_raw_parts(writer.mem, writer.size).to_vec();
            sys::WebPMemoryWriterClear(&mut writer);
            Some(out)
        }
    }
}

#[cfg(all(target_os = "windows", target_env = "gnu"))]
mod imp {
    pub const AVAILABLE: bool = false;

    pub fn encode_bgra(_bgra: &[u8], _w: usize, _h: usize, _stride: usize, _quality: f32) -> Option<Vec<u8>> {
        None
    }
}

pub use imp::{AVAILABLE, encode_bgra};

/// Map peek's moving JPEG quality (20..=85) to calibrated VP8 lossy WebP quality
/// (empirically matched or higher Y-SSIM than JPEG at ~half the wire size).
pub fn quality_for_moving(jpeg_q: u8) -> f32 {
    match jpeg_q {
        0..=20 => 20.0,
        21..=30 => 25.0,
        31..=45 => 30.0,
        46..=70 => 35.0,
        _ => 55.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_valid_vp8_webp_when_available() {
        if !AVAILABLE {
            return;
        }
        let (w, h) = (128, 128);
        let mut bgra = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let off = (y * w + x) * 4;
                bgra[off] = ((x * 3) & 255) as u8;
                bgra[off + 1] = ((y * 5) & 255) as u8;
                bgra[off + 2] = (((x + y) * 2) & 255) as u8;
                bgra[off + 3] = 255;
            }
        }
        let bytes = encode_bgra(&bgra, w, h, w * 4, quality_for_moving(70)).expect("webp encode");
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
        // Verify real decode via image-webp dev-dependency.
        let mut dec = image_webp::WebPDecoder::new(std::io::Cursor::new(&bytes)).expect("decode header");
        assert_eq!(dec.dimensions(), (w as u32, h as u32));
        let mut rgb = vec![0u8; dec.output_buffer_size().unwrap()];
        dec.read_image(&mut rgb).expect("decode pixels");
    }
}
