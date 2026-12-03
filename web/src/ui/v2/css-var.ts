// A ref that sets one CSS custom property on its element. cx-env V2 colors a board column by data (`style="--kc:…"`,
// the member's pick in the column editor), which a feature may not write inline (features/inline-style.test.ts): the
// value reaches the DOM the same way, through the element's style, without a style prop in the feature.
export const cssVar = (name: string, value: string) => (el: HTMLElement | null) => {
  el?.style.setProperty(name, value)
}
