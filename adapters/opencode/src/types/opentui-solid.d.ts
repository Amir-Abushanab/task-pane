// Just enough of solid-js and @opentui/solid's JSX for this plugin to
// typecheck without installing them: OpenCode supplies both at runtime and
// compiles the .tsx with OpenTUI's Solid transform. Shapes follow
// @opentui/solid 0.9 (src/types/elements.d.ts) and solid-js 1.9.

declare module '@opentui/solid/jsx-runtime' {
  type Color = string | object
  type Size = number | `${number}%` | 'auto'
  type Layout = {
    width?: Size
    height?: Size
    minWidth?: Size
    minHeight?: Size
    maxWidth?: Size
    maxHeight?: Size
    flexDirection?: 'row' | 'column' | 'row-reverse' | 'column-reverse'
    flexGrow?: number
    flexShrink?: number
    alignItems?: 'flex-start' | 'flex-end' | 'center' | 'stretch' | 'baseline'
    justifyContent?: 'flex-start' | 'flex-end' | 'center' | 'space-between' | 'space-around' | 'space-evenly'
    gap?: number
    padding?: number
    paddingLeft?: number
    paddingRight?: number
    paddingTop?: number
    paddingBottom?: number
    margin?: number
    marginTop?: number
    marginBottom?: number
    overflow?: 'visible' | 'hidden' | 'scroll'
    visible?: boolean
    onMouseDown?: (e: unknown) => void
    onMouseUp?: (e: unknown) => void
  }
  type TextStyle = { fg?: Color; bg?: Color; attributes?: number }
  export namespace JSX {
    type Element = object | string | number | boolean | null | undefined | Element[] | (() => Element)
    interface IntrinsicElements {
      box: Layout & {
        children?: Element
        border?: boolean
        borderStyle?: 'single' | 'double' | 'rounded' | 'heavy'
        borderColor?: Color
        backgroundColor?: Color
        title?: string
        focused?: boolean
      }
      text: Layout &
        TextStyle & {
          children?: Element
          content?: string
          wrapMode?: 'none' | 'char' | 'word'
          truncate?: boolean
          selectable?: boolean
        }
      span: TextStyle & { children?: Element; style?: TextStyle }
      b: TextStyle & { children?: Element; style?: TextStyle }
      br: {}
    }
    interface ElementChildrenAttribute {
      children: {}
    }
  }
}

declare module 'solid-js' {
  import type { JSX } from '@opentui/solid/jsx-runtime'
  export type { JSX }
  export type Accessor<T> = () => T
  export type Setter<T> = (v: T | ((prev: T) => T)) => T
  export function createSignal<T>(
    value: T,
    options?: { equals?: false | ((a: T, b: T) => boolean) },
  ): [Accessor<T>, Setter<T>]
  export function createEffect<T>(fn: (prev?: T) => T): void
  export function createMemo<T>(fn: (prev?: T) => T): Accessor<T>
  export function onCleanup(fn: () => void): void
  export function untrack<T>(fn: () => T): T
  export function For<T>(props: {
    each: readonly T[] | null | undefined | false
    fallback?: JSX.Element
    children: (item: T, index: Accessor<number>) => JSX.Element
  }): JSX.Element
  export function Show<T>(props: {
    when: T | null | undefined | false
    fallback?: JSX.Element
    children: JSX.Element
  }): JSX.Element
}
