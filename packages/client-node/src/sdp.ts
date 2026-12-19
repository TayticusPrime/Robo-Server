/** Just enough SDP parsing to answer a browser's offer: media sections, their mids, and codecs. */

export interface SdpCodec {
  payloadType: number;
  /** e.g. "H264", "VP8", "opus". */
  name: string;
  clockRate: number;
  /** The a=fmtp parameters, e.g. "profile-level-id=42e01f;packetization-mode=1". */
  fmtp: string;
}

export interface SdpMedia {
  kind: string;
  mid: string;
  codecs: SdpCodec[];
}

export function parseOfferMedia(sdp: string): SdpMedia[] {
  const media: SdpMedia[] = [];
  let current: (SdpMedia & { order: number[] }) | null = null;
  for (const raw of sdp.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      const [kind = '', , , ...pts] = line.slice(2).split(' ');
      current = { kind, mid: '', codecs: [], order: pts.map(Number).filter((n) => Number.isInteger(n)) };
      media.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('a=mid:')) current.mid = line.slice(6);
    const rtpmap = /^a=rtpmap:(\d+) ([^/]+)\/(\d+)/.exec(line);
    if (rtpmap) current.codecs.push({ payloadType: Number(rtpmap[1]), name: rtpmap[2]!, clockRate: Number(rtpmap[3]), fmtp: '' });
    const fmtp = /^a=fmtp:(\d+) (.*)$/.exec(line);
    if (fmtp) {
      const codec = current.codecs.find((c) => c.payloadType === Number(fmtp[1]));
      if (codec) codec.fmtp = fmtp[2]!;
    }
  }
  // Keep the offer's preference order (the order on the m= line).
  for (const m of media as (SdpMedia & { order: number[] })[]) {
    m.codecs.sort((a, b) => m.order.indexOf(a.payloadType) - m.order.indexOf(b.payloadType));
    delete (m as Partial<{ order: number[] }>).order;
  }
  return media;
}

function fmtpValue(fmtp: string, key: string): string | undefined {
  for (const part of fmtp.split(';')) {
    const [k, v] = part.split('=');
    if (k?.trim().toLowerCase() === key) return v?.trim();
  }
  return undefined;
}

/**
 * The offered H.264 codec to answer with: packetization-mode 1 is required (frames larger than one
 * packet). Constrained baseline (profile-level-id 42e0xx) is preferred, as hardware encoders such
 * as the Raspberry Pi's produce it and every browser decodes it.
 */
export function pickH264(media: SdpMedia): SdpCodec | undefined {
  const h264 = media.codecs.filter((c) => c.name.toUpperCase() === 'H264' && fmtpValue(c.fmtp, 'packetization-mode') === '1');
  const profile = (c: SdpCodec): string => (fmtpValue(c.fmtp, 'profile-level-id') ?? '').toLowerCase();
  return h264.find((c) => profile(c).startsWith('42e0')) ?? h264.find((c) => profile(c).startsWith('42')) ?? h264[0];
}
