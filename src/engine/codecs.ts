/** H.264 level (hex) that fits a resolution and frame rate (ITU-T H.264 Table A-1). */
export function avcLevelFor(width: number, height: number, fps: number): string {
  const frameMbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = frameMbs * fps;
  const levels: [number, number, number][] = [
    [0x1e, 1620, 40500],
    [0x1f, 3600, 108000],
    [0x20, 5120, 216000],
    [0x28, 8192, 245760],
    [0x2a, 8704, 522240],
    [0x32, 22080, 589824],
    [0x33, 36864, 983040],
    [0x34, 36864, 2073600],
  ];
  for (const [level, maxFs, maxMbps] of levels) if (frameMbs <= maxFs && mbps <= maxMbps) return level.toString(16).padStart(2, '0');
  return '34';
}

export interface EncoderChoice {
  config: VideoEncoderConfig;
  hardware: boolean;
}

/** Highest H.264 profile the browser can encode at this size, preferring hardware. */
export async function pickEncoderConfig(width: number, height: number, fps: number, bitrate: number): Promise<EncoderChoice> {
  const level = avcLevelFor(width, height, fps);
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
    for (const profile of ['6400', '4d00', '42e0']) {
      const config: VideoEncoderConfig = {
        codec: `avc1.${profile}${level}`,
        width,
        height,
        bitrate,
        framerate: fps,
        bitrateMode: 'variable',
        latencyMode: 'quality',
        avc: { format: 'avc' },
        hardwareAcceleration,
      };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) {
          return { config, hardware: hardwareAcceleration === 'prefer-hardware' };
        }
      } catch {
        /* try the next one */
      }
    }
  }
  throw new Error(`no H.264 encoder available for ${width}x${height}@${fps}`);
}

export interface CodecProbe {
  label: string;
  decodeHardware: boolean;
  decodeSoftware: boolean;
  encodeHardware: boolean;
  encodeSoftware: boolean;
}

export async function probeCodecs(): Promise<CodecProbe[]> {
  const cases = [
    { label: 'H.264 1080p30', codec: 'avc1.640028', width: 1920, height: 1080, fps: 30 },
    { label: 'H.264 2160p30', codec: 'avc1.640033', width: 3840, height: 2160, fps: 30 },
  ];
  const out: CodecProbe[] = [];
  for (const c of cases) {
    const dec = async (hardwareAcceleration: HardwareAcceleration) =>
      (await VideoDecoder.isConfigSupported({ codec: c.codec, codedWidth: c.width, codedHeight: c.height, hardwareAcceleration })).supported ?? false;
    const enc = async (hardwareAcceleration: HardwareAcceleration) => {
      for (const profile of ['6400', '4d00', '42e0']) {
        const codec = `avc1.${profile}${avcLevelFor(c.width, c.height, c.fps)}`;
        try {
          const s = await VideoEncoder.isConfigSupported({ codec, width: c.width, height: c.height, bitrate: 8e6, framerate: c.fps, hardwareAcceleration });
          if (s.supported) return true;
        } catch {
          /* unsupported */
        }
      }
      return false;
    };
    out.push({
      label: c.label,
      decodeHardware: await dec('prefer-hardware'),
      decodeSoftware: await dec('prefer-software'),
      encodeHardware: await enc('prefer-hardware'),
      encodeSoftware: await enc('prefer-software'),
    });
  }
  return out;
}
