# TokMu (TokenMusic)

A **zero-dependency, token-native music language and universal synthesis engine** designed for LLMs to compose, invent instruments, and stream stereo audio bar-by-bar.

- **Token-minimal:** ~20–30 tokens per bar for full multi-track arrangements (drums, chords, bass, melodies, and filter automation).
- **Universal `@def` instruments:** Zero hardcoded genre synths—define kicks, 303 acid lines, Karplus-Strong plucked strings, FM bells, vocal formant choirs, and glitch percussion inline in one line each.
- **Stream-first:** Pipe any streaming LLM directly into `tokmu.mjs --stream` to synthesize and play audio bar-by-bar in real time.
- **Zero dependencies:** Single Node.js file (`tokmu.mjs`), 44.1 kHz stereo 16-bit PCM/WAV output.

---

## Quick Start

Requires Node.js 18+.

```bash
# Render a .tmu file to stereo WAV
node tokmu.mjs examples/chimera.tmu

# Play on Linux (PulseAudio / PipeWire)
paplay examples/chimera.wav

# Stream bar-by-bar directly from stdin (e.g. an LLM token stream)
cat examples/chimera.tmu | node tokmu.mjs --stream | paplay --raw --rate=44100 --channels=2 --format=s16le
```

---

## Syntax Overview

A `.tmu` file (or stream) is a sequence of **bars** separated by blank lines or `---`.

### Global Controls
```text
@132          # BPM (30–300, can change mid-song; syncs stereo ping-pong delay)
swing 0.12    # Odd-step groove delay (0.0–0.45)
```

### Defining Instruments (`@def`)
Any instrument is a single flat recipe of orthogonal primitives. Re-emitting `@def <name> ...` in a later bar live-patches only the specified parameters.

```text
@def subkick osc:sine pitch:E1 penv:+26/38 env:0.002/0.3/0/0.06 drive:2.8 rumble:0.75 trig
@def hat     osc:noise+metal pitch:E5 env:0.001/0.05/0/0.02 filt:hp cut:0.84 pan:0.28
@def koto    poly osc:pluck:0.994 strum:22 env:0.001/0.45/0.15/0.35 filt:lp cut:0.78 rev:0.55 del:0.55
@def choir   poly osc:supersaw:5 detune:14 env:0.25/0.4/0.85/0.5 filt:formant:a cut:0.48 rev:0.85 duck:0.45
@def acid    mono glide:42 osc:saw+sqr filt:lp cut:0.32 res:7.2 fenv:0.42/110 drive:3.0 lfo:0.45/0.55/pan del:0.65
```

| Parameter | Values / Format | Description |
|---|---|---|
| `osc:` | `sine`, `tri`, `saw`, `sqr`, `pulse:<pw>`, `sub`, `supersaw:<n>`, `noise`, `metal`, `fm:<ratio>:<idx>`, `pluck:<damp>` | Blend multiple sources with `+` (e.g. `osc:saw+sub`, `osc:metal+noise`) |
| `pitch:` | Note (`E1`, `C3`) | Default pitch for compact drum-grid triggers (`x`/`o`/`g`) |
| `penv:` | `<semis>/<ms>` | Exponential pitch envelope (e.g. `penv:+26/38` for a kick) |
| `mono` / `poly` | flag | Monophonic sliding voice vs. polyphonic chords |
| `glide:` | `<ms>` | Pitch slide time when `~` is used |
| `detune:` | `<cents>` | Stereo L/R detuning |
| `strum:` | `<ms>` | Chord arpeggiation offset |
| `env:` | `<atk>/<dec>/<sus>/<rel>` | Amplitude ADSR (seconds) |
| `burst:` | `<n>/<ms>` | Multi-tap retrigger burst (claps, flams) |
| `filt:` | `lp`, `hp`, `bp`, `formant:<a\|e\|i\|o\|u>` | Filter mode (including 3-band vocal formants) |
| `cut:` | `0..1` or `a->b` | Filter cutoff (supports per-bar sweeps `cut:0.2->0.9`) |
| `res:` | `0.5..10.5` or `a->b` | Filter resonance Q (cascaded saturating filter above `2.5`) |
| `fenv:` | `<amt>/<ms>` | Filter cutoff envelope |
| `drive:` | `0.5..8` | Soft-clipping overdrive |
| `crush:` | `1..16` | Bitcrusher bit depth |
| `rumble:` | `0..1` | Low-passed sub-rumble tail |
| `lfo:` | `<hz>/<depth>/<cut\|pitch\|pan\|amp>` | LFO modulation |
| `pan:` / `vol:` | `-1..1` / `0..2.5` | Stereo pan and track gain |
| `rev:` / `del:` | `0..1.5` | Sends to master stereo reverb and dotted-8th ping-pong delay |
| `trig` / `duck:` | flag / `0..0.95` | Sidechain trigger source and ducking depth |

### Writing Bars
Any `@def` instrument name becomes a track (default aliases `K`, `S`, `H`, `B`, `C`, `L`, `A` are also pre-defined):

- **Compact drum grid:** `subkick: x...x...x...x...` (`x` accent, `o` normal, `g` ghost, `O` open, `c` clap, `.` rest)
- **Notes & chords:** `koto: Em9 - - - . . B4 . F5 - . . E5 - . .` (`-` sustains previous note/chord, `.` rests)
- **Expressive suffixes:** `!` accent (`E3!`), `~` pitch slide into next note (`E2~ E3`)
- **Inline bar automation:** append `[cut:0.3->0.9 res:6->9.5 crush:5]` to any track line.

---

## Examples

- [`examples/demo.tmu`](examples/demo.tmu) — 8-bar D-minor melodic electronic sketch (~180 tokens)
- [`examples/neon_solstice.tmu`](examples/neon_solstice.tmu) — 32-bar F-minor synthwave/house track
- [`examples/acid_vortex.tmu`](examples/acid_vortex.tmu) — 32-bar 138 BPM F-Phrygian warehouse acid techno
- [`examples/chimera.tmu`](examples/chimera.tmu) — 100% custom `@def` showcase (Karplus-Strong koto, morphing vocal formant choir, warehouse subkick, 303 acid, FM glass bells)

---

## License

MIT
