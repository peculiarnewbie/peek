//! Sending Ctrl+Alt+Del: Windows drops it from injected keys, so only
//! `SendSAS` in sas.dll can do it, and only from the service (as
//! LocalSystem) when the SoftwareSASGeneration policy lets services.

use windows::Win32::Foundation::FreeLibrary;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RegGetValueW};
use windows::core::{BOOL, PCSTR, w};

use crate::platform::SasState;

/// The policy key and value: 1 lets services send the secure attention
/// sequence, 3 lets services and Ease of Access apps, anything else (or
/// unset) lets neither.
const KEY: windows::core::PCWSTR = w!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System");
const VALUE: windows::core::PCWSTR = w!("SoftwareSASGeneration");

/// Whether a client can be sent Ctrl+Alt+Del from here: not the service,
/// the policy still refusing, or ready.
pub fn sas_state(is_service: bool) -> SasState {
    if !is_service {
        SasState::Service
    } else if generation().is_some_and(|v| matches!(v, 1 | 3)) {
        SasState::Ready
    } else {
        SasState::Policy
    }
}

/// The SoftwareSASGeneration value, read afresh each time: it is cheap,
/// and an administrator may have just changed it.
fn generation() -> Option<u32> {
    let mut value = 0u32;
    let mut len = size_of::<u32>() as u32;
    let err = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            KEY,
            VALUE,
            RRF_RT_REG_DWORD,
            None,
            Some((&raw mut value).cast()),
            Some(&mut len),
        )
    };
    (err.0 == 0 && len as usize == size_of::<u32>()).then_some(value)
}

/// Ask sas.dll to send Ctrl+Alt+Del. The caller has checked the service
/// and the policy; the call itself has no answer to check, as Windows
/// silently does nothing when it refuses.
pub fn send_sas() -> Result<(), &'static str> {
    let missing = "This Windows has no sas.dll to send Ctrl+Alt+Del with.";
    unsafe {
        let Ok(module) = LoadLibraryW(w!("sas.dll")) else { return Err(missing) };
        let Some(proc) = GetProcAddress(module, PCSTR(b"SendSAS\0".as_ptr())) else {
            let _ = FreeLibrary(module);
            return Err(missing);
        };
        let send: unsafe extern "system" fn(BOOL) = std::mem::transmute(proc);
        send(BOOL(0));
        let _ = FreeLibrary(module);
    }
    Ok(())
}
