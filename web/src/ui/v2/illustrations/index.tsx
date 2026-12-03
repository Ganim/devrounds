import type { ReactElement } from 'react'
import { Scene } from './Scene.tsx'

// One motif per kind of thing a DevRounds screen lists, drawn in a 200x140 box around (100, 70). The classes come
// from illustrations.css: c = glass card, l = text line, a/s = primary solid/soft, as = primary stroke, on = white
// mark over a primary fill, ds = danger outline. Spec: docs/superpowers/specs/2026-12-03-p5-empty-states.md.

/** A "+" badge on the card's corner: the screen's first item is one click away. */
const plus = (x: number, y: number) => (
  <g>
    <circle className="a" cx={x} cy={y} r="12" />
    <path className="on" d={`M${x} ${y - 5}v10M${x - 5} ${y}h10`} />
  </g>
)

const MOTIFS = {
  terminal: (
    <>
      <rect className="c" x="40" y="24" width="120" height="86" rx="13" />
      <path className="h" d="M40 42h120" />
      <circle className="dim" cx="53" cy="33" r="3" />
      <circle className="dim" cx="63" cy="33" r="3" />
      <circle className="dim" cx="73" cy="33" r="3" />
      <path className="as" d="M58 60l11 9-11 9" />
      <rect className="a blink" x="77" y="74" width="20" height="5" rx="2.5" />
      <path className="l" d="M58 95h46" />
      {plus(156, 28)}
    </>
  ),
  flow: (
    <>
      <path className="ls" d="M80 50c22 0 20 24 40 24M80 98c22 0 20-24 40-24" />
      <rect className="c" x="28" y="36" width="52" height="28" rx="9" />
      <path className="l" d="M40 50h26" />
      <rect className="c" x="28" y="84" width="52" height="28" rx="9" />
      <path className="l" d="M40 98h20" />
      <rect className="c" x="120" y="56" width="56" height="36" rx="10" />
      <circle className="a" cx="137" cy="74" r="8" />
      <path className="on" d="M134 70l7 4-7 4z" />
      <path className="l" d="M151 74h12" />
    </>
  ),
  search: (
    <>
      <rect className="c" x="34" y="26" width="104" height="84" rx="13" />
      <circle className="dim" cx="52" cy="48" r="4" />
      <path className="l" d="M63 48h50" />
      <circle className="dim" cx="52" cy="68" r="4" />
      <path className="l" d="M63 68h36" />
      <circle className="dim" cx="52" cy="88" r="4" />
      <path className="l" d="M63 88h44" />
      <circle className="c" cx="134" cy="80" r="21" />
      <circle className="as" cx="134" cy="80" r="14" />
      <path className="as" d="M145 92l14 14" style={{ strokeWidth: 7 }} />
    </>
  ),
  offline: (
    <>
      <circle className="c" cx="100" cy="70" r="46" />
      <path className="ls" d="M70 66a42 42 0 0 1 60 0M79 77a28 28 0 0 1 42 0M89 88a14 14 0 0 1 22 0" />
      <circle className="dim" cx="100" cy="98" r="4" />
      <path className="as" d="M74 42l52 58" />
    </>
  ),
  error: (
    <>
      <rect className="c" x="44" y="26" width="112" height="84" rx="13" />
      <path className="ds" d="M100 42l28 48H72z" />
      <path className="on" d="M100 58v14" style={{ stroke: 'var(--v2-danger)' }} />
      <circle className="d" cx="100" cy="80" r="2.8" />
    </>
  ),
  inbox: (
    <>
      <rect className="c" x="42" y="38" width="116" height="72" rx="13" />
      <path className="ls" d="M42 76h28l7 12h46l7-12h28" />
      <path className="as" d="M100 22v32M89 43l11 11 11-11" />
    </>
  ),
  chat: (
    <>
      <path
        className="c"
        d="M36 38a12 12 0 0 1 12-12h64a12 12 0 0 1 12 12v32a12 12 0 0 1-12 12H62l-14 12v-12a12 12 0 0 1-12-12z"
      />
      <path className="l" d="M52 46h52M52 62h34" />
      <path
        className="a"
        d="M96 74a10 10 0 0 1 10-10h48a10 10 0 0 1 10 10v20a10 10 0 0 1-10 10h-2v12l-14-12h-32a10 10 0 0 1-10-10z"
      />
      <circle className="onf" cx="118" cy="84" r="3" />
      <circle className="onf" cx="130" cy="84" r="3" />
      <circle className="onf" cx="142" cy="84" r="3" />
    </>
  ),
  machine: (
    <>
      <rect className="c" x="44" y="26" width="112" height="72" rx="12" />
      <path className="ls" d="M100 98v12M80 112h40" />
      <path className="as" d="M58 64h18l7-14 12 28 9-14h38" />
      {plus(154, 30)}
    </>
  ),
  key: (
    <>
      <rect className="c" x="44" y="30" width="112" height="78" rx="13" />
      <circle className="as" cx="80" cy="69" r="13" />
      <path className="as" d="M93 69h42M125 69v11M135 69v8" />
      <path className="l" d="M58 96h30" />
    </>
  ),
  board: (
    <>
      <rect className="c" x="30" y="26" width="140" height="86" rx="13" />
      <rect className="c2" x="40" y="36" width="36" height="66" rx="7" />
      <rect className="c2" x="82" y="36" width="36" height="66" rx="7" />
      <rect className="c2" x="124" y="36" width="36" height="66" rx="7" />
      <rect className="s" x="45" y="42" width="26" height="14" rx="4" />
      <rect className="s" x="45" y="60" width="26" height="14" rx="4" />
      <rect className="a" x="87" y="42" width="26" height="14" rx="4" />
      <path className="ad" d="M129 48h16" />
    </>
  ),
  calendar: (
    <>
      <rect className="c" x="46" y="26" width="108" height="86" rx="13" />
      <path className="a" d="M46 39a13 13 0 0 1 13-13h82a13 13 0 0 1 13 13v9H46z" />
      <path className="on" d="M72 20v12M128 20v12" />
      {[62, 80, 98, 116, 134].map((x) =>
        [62, 78, 94].map((y) => <circle key={`${x}-${y}`} className="dim" cx={x} cy={y} r="3" />),
      )}
      <circle className="a" cx="116" cy="78" r="7" />
    </>
  ),
  mail: (
    <>
      <rect className="c" x="40" y="34" width="120" height="78" rx="12" />
      <path className="ls" d="M44 40l56 38 56-38" />
      <circle className="a" cx="156" cy="36" r="9" />
    </>
  ),
  branch: (
    <>
      <path className="ls" d="M76 40v62M76 58c0 22 48 12 48 34" />
      <circle className="c" cx="76" cy="38" r="11" />
      <circle className="c" cx="76" cy="104" r="11" />
      <circle className="a" cx="124" cy="96" r="12" />
      <path className="on" d="M119 96l4 4 7-8" />
      <circle className="c" cx="124" cy="44" r="9" />
      <path className="ad" d="M124 53v28" />
    </>
  ),
  clock: (
    <>
      <circle className="c" cx="100" cy="70" r="44" />
      <path className="h" d="M100 32v6M100 102v6M62 70h6M132 70h6" style={{ strokeWidth: 3 }} />
      <path className="as" d="M100 46v24l16 11" />
      <circle className="a" cx="100" cy="70" r="4" />
    </>
  ),
  check: (
    <>
      <circle className="s" cx="100" cy="70" r="44" />
      <circle className="c" cx="100" cy="70" r="32" />
      <circle className="a" cx="100" cy="70" r="22" />
      <path className="on" d="M90 70l7 7 13-14" />
    </>
  ),
  radar: (
    <>
      <circle className="c" cx="100" cy="70" r="46" />
      <circle className="h" cx="100" cy="70" r="31" />
      <circle className="h" cx="100" cy="70" r="16" />
      <path className="s" d="M100 70V24a46 46 0 0 1 40 23z" />
      <path className="as" d="M100 70l40-23" style={{ strokeWidth: 3 }} />
      <circle className="a" cx="124" cy="52" r="5" />
      <circle className="dim" cx="80" cy="92" r="3.5" />
    </>
  ),
  stack: (
    <>
      <rect className="c2" x="58" y="24" width="84" height="22" rx="8" />
      <rect className="c" x="50" y="40" width="100" height="28" rx="10" />
      <rect className="c" x="42" y="62" width="116" height="46" rx="12" />
      <circle className="a" cx="62" cy="85" r="7" />
      <path className="l" d="M78 85h50" />
      <path className="l" d="M64 54h40" style={{ strokeWidth: 4 }} />
    </>
  ),
  document: (
    <>
      <path className="c" d="M58 22h58l26 26v62a8 8 0 0 1-8 8H58a8 8 0 0 1-8-8V30a8 8 0 0 1 8-8z" />
      <path className="h" d="M116 22v26h26" />
      <rect className="s" x="62" y="58" width="68" height="40" rx="6" />
      <path className="a" d="M66 94l18-20 12 12 8-8 22 16z" />
      <circle className="a" cx="116" cy="68" r="5" />
    </>
  ),
  bolt: (
    <>
      <rect className="c" x="52" y="24" width="96" height="88" rx="14" />
      <path className="a" d="M106 36l-26 38h18l-6 30 28-40h-19z" />
    </>
  ),
  plug: (
    <>
      <path className="ls" d="M28 70h22M150 70h22" />
      <rect className="c" x="50" y="50" width="38" height="40" rx="10" />
      <path className="ls" d="M88 60h12M88 80h12" />
      <rect className="c" x="112" y="50" width="38" height="40" rx="10" />
      <rect className="a" x="104" y="54" width="8" height="32" rx="3" />
      <path className="ad" d="M100 44v-14M100 96v14" />
    </>
  ),
  browser: (
    <>
      <rect className="c" x="34" y="26" width="132" height="86" rx="13" />
      <path className="h" d="M34 46h132" />
      <circle className="dim" cx="47" cy="36" r="3" />
      <circle className="dim" cx="57" cy="36" r="3" />
      <rect className="c2" x="70" y="31" width="82" height="10" rx="5" />
      <circle className="as" cx="100" cy="78" r="17" />
      <path className="as" d="M83 78h34M100 61c-8 10-8 24 0 34M100 61c8 10 8 24 0 34" style={{ strokeWidth: 3 }} />
    </>
  ),
  shield: (
    <>
      <path className="c" d="M100 20l40 14v30c0 26-17 43-40 52-23-9-40-26-40-52V34z" />
      <path className="as" d="M84 66l11 11 22-22" />
    </>
  ),
  conversation: (
    <>
      <rect className="c" x="30" y="26" width="52" height="86" rx="12" />
      <path className="l" d="M42 44h28M42 62h22M42 80h26" style={{ strokeWidth: 4 }} />
      <rect className="c" x="90" y="26" width="80" height="86" rx="12" />
      <path className="ad" d="M108 56h44M108 70h30" />
      <path className="as" d="M64 98l12-10" style={{ strokeWidth: 3 }} />
      <circle className="a" cx="58" cy="102" r="5" />
    </>
  ),
} satisfies Record<string, ReactElement>

export type ArtName = keyof typeof MOTIFS
export const ART_NAMES = Object.keys(MOTIFS) as ArtName[]

/** The empty-state illustration `name`, decorative (aria-hidden), sized by its container. */
export function Illustration({ name }: { name: ArtName }) {
  return <Scene>{MOTIFS[name]}</Scene>
}
