/*
 * Derived from micromark-extension-math (lib/syntax.js), MIT License,
 * Copyright (c) 2020 Titus Wormer <tituswormer@gmail.com>.
 * See THIRD_PARTY_NOTICES.md for the full license text.
 */

import { codes } from "micromark-util-symbol";
import type { Extension } from "micromark-util-types";
import { mathFlow } from "./math-flow";
import { mathTextBackslash, mathTextDollar } from "./math-text";

/**
 * micromark extension for chat math: `$x$`, `$$x$$`, `\(x\)` and `\[x\]` in
 * text, and `$$` / `\[` blocks. The token names match the ones
 * `mdast-util-math` turns into `math` and `inlineMath` nodes. Without
 * `backslash`, only dollars open math, as on GitHub, where `\[` is a bracket.
 */
export function mousseMath({ backslash = true }: { backslash?: boolean } = {}): Extension {
  return {
    flow: {
      [codes.dollarSign]: mathFlow,
      ...(backslash ? { [codes.backslash]: mathFlow } : {}),
    },
    text: {
      [codes.dollarSign]: mathTextDollar,
      ...(backslash ? { [codes.backslash]: mathTextBackslash } : {}),
    },
  };
}
