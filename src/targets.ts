/**
 * Delivery and playback-normalisation targets.
 *
 * Every number in this file was read off the publisher's own page or PDF on
 * the date in `CHECKED`. Where a platform publishes no figure, the entry says
 * so and computes nothing: the "-14 LUFS everywhere" table that circulates is
 * mostly one blog citing another.
 */
export const CHECKED = '2026-12-24';

export interface Source {
  title: string;
  url: string;
}

interface Base {
  id: string;
  name: string;
  /** One or two sentences on what the publisher actually says. */
  says: string;
  sources: Source[];
}

/** A player that changes gain at playback, with a published reference level. */
export interface NormalizingTarget extends Base {
  kind: 'normalization';
  targetLufs: number;
  /**
   * How a quieter track is raised: only into peak headroom, into a limiter, or
   * in some way the publisher does not document.
   */
  raises: 'into_headroom' | 'with_limiter' | 'undocumented';
  /** True-peak ceiling respected when raising into headroom, dBTP. */
  headroomCeilingDbtp?: number;
  /** Recommended true-peak maximum for the master, dBTP. */
  truePeakMaxDbtp?: number;
  /** Stricter true-peak maximum the publisher asks of masters louder than the target. */
  truePeakMaxWhenLouderDbtp?: number;
}

/** A specification a deliverable is checked against. */
export interface SpecTarget extends Base {
  kind: 'spec';
  targetLufs: number;
  /** Permitted deviation below and above the target, LU. */
  toleranceLu: [number, number];
  truePeakMaxDbtp: number;
}

/** A platform that publishes no loudness figure of its own. */
export interface UnpublishedTarget extends Base {
  kind: 'unpublished';
  /** Set where the publisher says outright that it leaves levels alone. */
  verdict?: string;
}

export type Target = NormalizingTarget | SpecTarget | UnpublishedTarget;

const SPOTIFY: Source = {
  title: 'Spotify for Artists: Loudness normalization',
  url: 'https://support.spotify.com/us/artists/article/loudness-normalization/',
};
const APPLE_PODCASTS: Source = {
  title: 'Apple Podcasts for Creators: Audio requirements',
  url: 'https://podcasters.apple.com/support/893-audio-requirements',
};

function spotify(id: string, mode: string, targetLufs: number, loud: boolean): NormalizingTarget {
  return {
    id,
    name: `Spotify (${mode})`,
    kind: 'normalization',
    targetLufs,
    raises: loud ? 'with_limiter' : 'into_headroom',
    headroomCeilingDbtp: -1,
    truePeakMaxDbtp: -1,
    truePeakMaxWhenLouderDbtp: -2,
    says: loud
      ? 'Premium setting. Spotify sets this level "regardless of maximum True Peak" and applies ' +
        'a limiter that engages at -1 dB.'
      : `Spotify adjusts tracks to ${targetLufs} LUFS (ITU 1770). Louder masters get negative ` +
        'gain; softer ones get positive gain only until 1 dB of true-peak headroom is left. ' +
        'Albums are normalised as a whole. The web player does not normalise.',
    sources: [SPOTIFY],
  };
}

export const TARGETS: readonly Target[] = [
  spotify('spotify', 'Normal', -14, false),
  spotify('spotify_loud', 'Loud', -11, true),
  spotify('spotify_quiet', 'Quiet', -19, false),
  {
    id: 'apple_music',
    name: 'Apple Music (Sound Check)',
    kind: 'normalization',
    targetLufs: -16,
    raises: 'undocumented',
    says:
      'Apple publishes no Sound Check figure in its Apple Music documentation. The -16 used ' +
      'here is from Apple\u2019s podcast audio requirements, which say that with Sound Check ' +
      'enabled content "will consistently have playback levels at -16 dB". Apple Digital ' +
      'Masters says Sound Check will "raise or lower" each track and recommends 1 dB of ' +
      'headroom; how far a quiet track is raised is not documented.',
    truePeakMaxDbtp: -1,
    sources: [
      APPLE_PODCASTS,
      {
        title: 'Apple Digital Masters (April 2021)',
        url: 'https://www.apple.com/apple-music/apple-digital-masters/docs/apple-digital-masters.pdf',
      },
    ],
  },
  {
    id: 'apple_podcasts',
    name: 'Apple Podcasts',
    kind: 'spec',
    targetLufs: -16,
    toleranceLu: [1, 1],
    truePeakMaxDbtp: -1,
    says:
      'Apple recommends that "overall loudness remains around -16 dB LKFS, with a +/- 1 dB ' +
      'tolerance, and that the true-peak value doesn\u2019t exceed -1 dB FS", per BS.1770-5.',
    sources: [APPLE_PODCASTS],
  },
  {
    id: 'soundcloud',
    name: 'SoundCloud',
    kind: 'normalization',
    targetLufs: -14,
    raises: 'undocumented',
    truePeakMaxDbtp: -1,
    truePeakMaxWhenLouderDbtp: -2,
    says:
      'SoundCloud says it "applies Loudness Normalization to your tracks as they\u2019re played" ' +
      'and to master at -14 LUFS integrated, below -1 dBTP (-2 dBTP if louder). It does not ' +
      'say whether quieter tracks are raised.',
    sources: [
      {
        title: 'SoundCloud Help: Will SoundCloud play my track at the level it\u2019s mastered?',
        url: 'https://help.soundcloud.com/hc/en-us/articles/360053660014-Will-SoundCloud-play-my-track-at-the-level-it-s-mastered',
      },
    ],
  },
  {
    id: 'youtube',
    name: 'YouTube',
    kind: 'unpublished',
    says:
      'Google publishes no loudness target. Its help pages describe "stable volume", a ' +
      'dynamic-range feature, and nothing else. The widely repeated "-14 LUFS, turns down ' +
      'only" is not something Google states anywhere I could find.',
    sources: [
      {
        title: 'YouTube Help: Stable volume',
        url: 'https://support.google.com/youtube/answer/14106294',
      },
    ],
  },
  {
    id: 'tidal',
    name: 'TIDAL',
    kind: 'unpublished',
    says:
      'TIDAL\u2019s help centre publishes no target. Its open-source web player applies a ' +
      'server-supplied ReplayGain value plus 4 dB, capped at unity gain, with album mode as ' +
      'the default: it turns down and never up. The "-14 LUFS" usually quoted is an inference.',
    sources: [
      {
        title: 'tidal-music/tidal-sdk-web: player/src/internal/helpers/normalize-volume.ts',
        url: 'https://github.com/tidal-music/tidal-sdk-web/blob/main/packages/player/src/internal/helpers/normalize-volume.ts',
      },
    ],
  },
  {
    id: 'amazon_music',
    name: 'Amazon Music',
    kind: 'unpublished',
    says:
      'Amazon documents that a Loudness Normalization switch exists and gives no figure. The ' +
      '"-14 LUFS, -2 dBTP" often attributed to Amazon Music is from the Alexa skills ' +
      'documentation, which is a different product.',
    sources: [
      {
        title: 'Amazon Music Help: Loudness Normalization',
        url: 'https://www.amazon.com/gp/help/customer/display.html?nodeId=TgG1d8mPjGwf885hRP',
      },
    ],
  },
  {
    id: 'deezer',
    name: 'Deezer',
    kind: 'unpublished',
    says:
      'Deezer documents a "Normalise volume" switch, on by default, and gives no figure. ' +
      'The "-15 LUFS" in circulation has no Deezer source that I could find.',
    sources: [
      {
        title: 'Deezer Support: Volume Normalization on Deezer',
        url: 'https://support.deezer.com/hc/en-gb/articles/360005369938-Volume-Normalization-on-Deezer',
      },
      {
        title: 'Deezer Community: All about volume normalization (staff post, 2020)',
        url: 'https://en.deezercommunity.com/product-updates/all-about-volume-normalization-62622',
      },
    ],
  },
  {
    id: 'bandcamp',
    name: 'Bandcamp',
    kind: 'unpublished',
    verdict: 'Played as mastered. Bandcamp says it does not normalise.',
    says:
      'Bandcamp does not normalise: "We don\u2019t have a recommended LUFS level for your ' +
      'uploads. Our encoding process will leave the audio unchanged."',
    sources: [
      {
        title: 'Bandcamp Help: Is there a required LUFS setting for my audio files?',
        url: 'https://get.bandcamp.help/en/articles/15263082-is-there-a-required-lufs-setting-for-my-audio-files',
      },
    ],
  },
  {
    id: 'ebu_r128',
    name: 'EBU R 128 (broadcast)',
    kind: 'spec',
    targetLufs: -23,
    toleranceLu: [1, 1],
    truePeakMaxDbtp: -1,
    says:
      'Programme loudness "shall be normalised to a Target Level of -23.0 LUFS", with ' +
      '\u00b11.0 LU permitted where the target is not practically achievable (live), ' +
      '\u00b10.2 LU allowed for measurement error, and a maximum true peak of -1 dBTP. ' +
      'This checks against the \u00b11.0 LU window.',
    sources: [
      {
        title: 'EBU R 128-2023 (v5), Loudness normalisation and permitted maximum level',
        url: 'https://tech.ebu.ch/publications/r128',
      },
    ],
  },
  {
    id: 'atsc_a85',
    name: 'ATSC A/85 (US broadcast)',
    kind: 'spec',
    targetLufs: -24,
    toleranceLu: [2, 2],
    truePeakMaxDbtp: -2,
    says:
      'For content exchanged without metadata "the Target Loudness value should be -24 LKFS", ' +
      'with about \u00b12 dB of measurement tolerance anticipated and true peak kept below ' +
      '-2 dBTP. A/85 anchors on dialogue where there is dialogue; this compares the ' +
      'whole-programme figure.',
    sources: [
      {
        title: 'ATSC A/85:2026-07, Techniques for Establishing and Maintaining Audio Loudness',
        url: 'https://www.atsc.org/atsc-documents/a85-techniques-for-establishing-and-maintaining-audio-loudness/',
      },
    ],
  },
  {
    id: 'aes_td1008_track',
    name: 'AES TD1008 (streaming, track-normalised music)',
    kind: 'spec',
    targetLufs: -16,
    toleranceLu: [4, 0.2],
    truePeakMaxDbtp: -1,
    says:
      'AES recommends distributing track-normalised music at -16 LUFS with an upper tolerance ' +
      'of +0.2 LU, keeping integrated loudness above -20 LUFS, and a maximum true peak of ' +
      '-1 dBTP at the codec input. (With album normalisation the figure is -14 for the ' +
      'loudest track.)',
    sources: [
      {
        title: 'AES Technical Document AESTD1008.1.21-9 (September 2021)',
        url: 'https://www.aes.org/technical/documentDownloads.cfm?docID=731',
      },
    ],
  },
];

export function findTarget(id: string): Target | undefined {
  return TARGETS.find((target) => target.id === id);
}

export interface Outcome {
  id: string;
  name: string;
  kind: Target['kind'];
  /** The published reference level, LUFS. Null when the platform publishes none. */
  targetLufs: number | null;
  /** Gain the player would apply, dB. Null when unknown or not applicable. */
  gainDb: number | null;
  /** Loudness after that gain, LUFS. */
  resultingLufs: number | null;
  /** For specs: whether loudness is inside the published tolerance. */
  withinTolerance: boolean | null;
  /** Whether the true peak meets the publisher's stated maximum. Null when there is none. */
  truePeakOk: boolean | null;
  verdict: string;
  says: string;
  sources: Source[];
}

const signed = (value: number): string =>
  `${value >= 0 ? '+' : '\u2212'}${Math.abs(value).toFixed(1)}`;
const lufs = (value: number): string =>
  `${value < 0 ? '\u2212' : ''}${Math.abs(value).toFixed(1)} LUFS`;

function truePeakVerdict(
  truePeak: number | null,
  limit: number | undefined,
): { ok: boolean | null; text: string } {
  if (truePeak === null || limit === undefined) return { ok: null, text: '' };
  if (truePeak <= limit) return { ok: true, text: '' };
  return {
    ok: false,
    text: ` True peak is ${signed(truePeak)} dBTP; the stated maximum is ${signed(limit)} dBTP.`,
  };
}

/** What happens to a programme of this loudness and true peak on one target. */
export function outcome(target: Target, integrated: number, truePeak: number | null): Outcome {
  const base = {
    id: target.id,
    name: target.name,
    kind: target.kind,
    says: target.says,
    sources: target.sources,
  };

  if (target.kind === 'unpublished') {
    return {
      ...base,
      targetLufs: null,
      gainDb: null,
      resultingLufs: null,
      withinTolerance: null,
      truePeakOk: null,
      verdict: target.verdict ?? 'No published figure, so nothing to compute.',
    };
  }

  if (target.kind === 'spec') {
    const offset = integrated - target.targetLufs;
    const within = offset >= -target.toleranceLu[0] && offset <= target.toleranceLu[1];
    const peak = truePeakVerdict(truePeak, target.truePeakMaxDbtp);
    const position =
      Math.abs(offset) < 0.05
        ? 'On target.'
        : `${Math.abs(offset).toFixed(1)} LU ${offset > 0 ? 'above' : 'below'} target, ` +
          `${within ? 'inside' : 'outside'} tolerance.`;
    return {
      ...base,
      targetLufs: target.targetLufs,
      gainDb: null,
      resultingLufs: null,
      withinTolerance: within,
      truePeakOk: peak.ok,
      verdict: position + peak.text,
    };
  }

  const wanted = target.targetLufs - integrated;
  const limit =
    integrated > target.targetLufs && target.truePeakMaxWhenLouderDbtp !== undefined
      ? target.truePeakMaxWhenLouderDbtp
      : target.truePeakMaxDbtp;
  const peak = truePeakVerdict(truePeak, limit);

  let gain: number | null;
  let verdict: string;
  if (wanted <= 0) {
    gain = wanted;
    verdict =
      Math.abs(wanted) < 0.05
        ? 'On target; played as mastered.'
        : `Turned down ${Math.abs(wanted).toFixed(1)} dB to ${lufs(target.targetLufs)}.`;
  } else if (target.raises === 'undocumented') {
    gain = null;
    verdict =
      `${wanted.toFixed(1)} LU under the reference. Whether, and how far, it is raised is ` +
      'not documented.';
  } else if (target.raises === 'with_limiter') {
    gain = wanted;
    const over = truePeak !== null && truePeak + wanted > -1;
    verdict =
      `Turned up ${wanted.toFixed(1)} dB to ${lufs(target.targetLufs)}` +
      (over ? ', through a limiter: the peaks do not have that much room.' : '.');
  } else if (truePeak === null) {
    gain = wanted;
    verdict = `Turned up at most ${wanted.toFixed(1)} dB; the true peak is needed to say how far.`;
  } else {
    const room = Math.max(0, (target.headroomCeilingDbtp ?? 0) - truePeak);
    gain = Math.min(wanted, room);
    verdict =
      gain >= wanted
        ? `Turned up ${wanted.toFixed(1)} dB to ${lufs(target.targetLufs)}.`
        : gain > 0
          ? `Turned up ${gain.toFixed(1)} dB, to ${lufs(integrated + gain)}: the peaks run out ` +
            `of room ${(wanted - gain).toFixed(1)} dB short of ${lufs(target.targetLufs)}.`
          : `Not raised: there is no peak headroom. Plays ${wanted.toFixed(1)} LU under the ` +
            'reference.';
  }

  return {
    ...base,
    targetLufs: target.targetLufs,
    gainDb: gain,
    resultingLufs: gain === null ? null : integrated + gain,
    withinTolerance: null,
    truePeakOk: peak.ok,
    verdict: verdict + peak.text,
  };
}

export function outcomes(
  integrated: number,
  truePeak: number | null,
  ids?: readonly string[],
): Outcome[] {
  const chosen = ids && ids.length > 0 ? TARGETS.filter((t) => ids.includes(t.id)) : TARGETS;
  return chosen.map((target) => outcome(target, integrated, truePeak));
}
