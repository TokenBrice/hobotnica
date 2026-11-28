Hobotnica vendors a prebuilt `@pierre/words` tarball snapshot (`pierre-words-0.2.2-t3.4-7c04b7f1.tgz`) referenced from `apps/cockpit/package.json`.

The snapshot originates from the `fork/t3-words` branch of [pierrecomputer/pierre](https://github.com/pierrecomputer/pierre), with `t3-fork.json` inside the archive recording the source commit and upstream base. It adds opt-in options, all off by default so default output stays byte-identical to upstream:

- `singleTilde: false`: only `~~` strikes.
- `windowsPaths`: backslashes in Windows drive paths stay.
- `codeMeta`: code fence info after the language becomes `data-meta`.
- `sourcePositions`: `data-sourcepos` byte ranges on list items, links, images, code blocks, math and directives.
- `directives`: the named remark-directive text and leaf directives.
- `escapeHtml`: raw HTML renders as escaped text.
- `leadingWhitespace`: spaces typed at the start of paragraph lines show, in `data-leading-whitespace` spans.
- `texDelimiters`: with `math`, `\(…\)` and `\[…\]` are math, as llm-math reads them.
- `autolinkBoundaries`: end ASCII bare URLs before CJK/Arabic punctuation and keep trailing `_`/`~` when not closing emphasis.

To replace the vendored tarball, build and pack `@pierre/words` (`moon run words:build` or `node scripts/build.ts && tsdown`, then `npm pack` in `packages/words`), place the archive in `apps/cockpit/deps/`, update the `@pierre/words` file path in `apps/cockpit/package.json`, and run `vp i`.

Update it by rebuilding the tarball rather than adding a pnpm patch: replacing the archive drops patches without a trace.
