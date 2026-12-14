import { execFileSync } from 'node:child_process';

/** The client bounds the base64 value carried in a card at 48 KiB. */
export const MAX_BASE64_BYTES = 48 * 1024;
export const MAX_JPEG_BYTES = Math.floor(MAX_BASE64_BYTES * 3 / 4);
export const MAX_WIDTH = 320;
export const MAX_HEIGHT = 200;

const WINDOWS_CAPTURE = [
  '$ErrorActionPreference = "Stop";',
  'Add-Type -AssemblyName System.Drawing;',
  'Add-Type -AssemblyName System.Windows.Forms;',
  '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;',
  '$screen = New-Object System.Drawing.Bitmap($b.Width, $b.Height);',
  '$g = [System.Drawing.Graphics]::FromImage($screen);',
  '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size);',
  '$scale = [Math]::Min(320.0 / $b.Width, 200.0 / $b.Height);',
  '$w = [Math]::Max(1, [Math]::Floor($b.Width * $scale));',
  '$h = [Math]::Max(1, [Math]::Floor($b.Height * $scale));',
  '$thumb = New-Object System.Drawing.Bitmap -ArgumentList ([int]$w), ([int]$h);',
  '$tg = [System.Drawing.Graphics]::FromImage($thumb);',
  '$tg.DrawImage($screen, 0, 0, [int]$w, [int]$h);',
  '$stream = New-Object System.IO.MemoryStream;',
  '$thumb.Save($stream, [System.Drawing.Imaging.ImageFormat]::Jpeg);',
  '[Convert]::ToBase64String($stream.ToArray());',
].join(' ');

function command(file, args, input) {
  return execFileSync(file, args, {
    input,
    encoding: null,
    // Leave time for both Wayland commands inside the 6 s card deadline.
    timeout: file === 'powershell.exe' ? 5000 : 2300,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

function checkedJpeg(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (bytes.length > MAX_JPEG_BYTES) throw new Error('The desktop thumbnail is larger than 48 KiB.');
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    throw new Error('The capture program did not return a JPEG image.');
  }
  return bytes;
}

function checkedBase64(value) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8').trim() : String(value).trim();
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw new Error('Windows capture returned invalid image data.');
  }
  return checkedJpeg(Buffer.from(text, 'base64'));
}

/**
 * Capture a small JPEG without creating a file. The runner is injectable so
 * the provider can be tested with synthetic output and no desktop access.
 */
export function captureDesktop({ platform = process.platform, env = process.env, run = command } = {}) {
  if (platform === 'win32') {
    try {
      return checkedBase64(run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_CAPTURE]));
    } catch (error) {
      if (error instanceof Error && error.message.includes('48 KiB')) throw error;
      throw new Error('Windows desktop capture is unavailable.');
    }
  }

  if (env.WAYLAND_DISPLAY) {
    try {
      const raw = run('grim', ['-t', 'png', '-']);
      return checkedJpeg(run('convert', ['png:-', '-resize', '320x200>', '-quality', '55', '-define', 'jpeg:extent=36000', 'jpeg:-'], raw));
    } catch (error) {
      if (error instanceof Error && error.message.includes('48 KiB')) throw error;
      throw new Error('Wayland desktop capture is unavailable. Install grim and ImageMagick.');
    }
  }

  if (!env.DISPLAY) {
    throw new Error('No graphical display session is available.');
  }
  try {
    return checkedJpeg(run('import', ['-window', 'root', '-resize', '320x200>', '-quality', '55', '-define', 'jpeg:extent=36000', 'jpeg:-']));
  } catch (error) {
    if (error instanceof Error && error.message.includes('48 KiB')) throw error;
    throw new Error('X11 desktop capture is unavailable. Install ImageMagick.');
  }
}

export function jpegBase64(bytes) {
  const encoded = checkedJpeg(bytes).toString('base64');
  if (encoded.length > MAX_BASE64_BYTES) {
    throw new Error('The encoded desktop thumbnail is larger than 48 KiB.');
  }
  return encoded;
}
