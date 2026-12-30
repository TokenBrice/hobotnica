import type {
  WireFilesystemBrowseResult,
  WireProjectCloneSnapshot,
  WireSourceControlCloneProtocol,
  WireSourceControlLookupRepositoryResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { isPathLikeInput } from "@hobotnica/shared/path";
import type { KeyboardEvent } from "react";

import { getT, type Translator } from "../../i18n/index.ts";

export type ModalView = "sources" | "new" | "local" | "git-url" | "github";

export type SmartSourceMatch =
  | { readonly view: "local"; readonly value: string; readonly label: string }
  | { readonly view: "git-url"; readonly value: string; readonly label: string }
  | { readonly view: "github"; readonly value: string; readonly label: string };

export interface PathBreadcrumbSegment {
  readonly label: string;
  readonly path: string;
}

export type CloneErrorState =
  | { readonly kind: "missing-dest" }
  | { readonly kind: "missing-url" }
  | { readonly kind: "external"; readonly message: string };

export interface NewProjectWarning {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly commitError: string;
}

export interface ScopedBrowseState {
  readonly browseKey: string;
  readonly targetDir: string;
  readonly isDirectPath: boolean;
  readonly result: WireFilesystemBrowseResult;
}

export interface ResolvedGithubRepo {
  readonly forInput: string;
  readonly repo: WireSourceControlLookupRepositoryResult;
}

export interface FooterHint {
  readonly keycap: string;
  readonly label: string;
}

const GITHUB_SHORTHAND_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+(?:\.git)?$/u;
const GIT_URL_PATTERN = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@[^\s:]+:)/i;
const HOME_ROOT_PATTERN = /^(\/(?:home|Users)\/[^/]+)(?:\/(.*))?$/u;

export const CLONE_PROTOCOL_OPTIONS: ReadonlyArray<{
  readonly id: WireSourceControlCloneProtocol;
  readonly label: string;
}> = [
  { id: "auto", label: "Auto" },
  { id: "ssh", label: "SSH" },
  { id: "https", label: "HTTPS" },
];

export const STEP_CTA_CLASS =
  "cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-40";

export function detectAddProjectInput(
  raw: string,
  t: Translator = getT("projects"),
): SmartSourceMatch | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (isPathLikeInput(trimmed)) {
    return { view: "local", value: trimmed, label: t("Local folder") };
  }
  if (GIT_URL_PATTERN.test(trimmed)) {
    return { view: "git-url", value: trimmed, label: "Git URL" };
  }
  if (GITHUB_SHORTHAND_PATTERN.test(trimmed)) {
    return { view: "github", value: trimmed, label: t("GitHub repository") };
  }
  return null;
}

export function ensureTrailingSlash(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (trimmed.length === 0 || trimmed === "~") return "~/";
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return trimmed;
  return `${trimmed}/`;
}

export function stripTrailingSlashes(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (trimmed === "/" || trimmed === "\\" || trimmed === "~") return trimmed;
  if (/^[A-Za-z]:[\\/]$/u.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/u, "");
}

export function inferFolderBasename(dirPath: string): string {
  const cleaned = stripTrailingSlashes(dirPath);
  if (cleaned.length === 0 || cleaned === "/" || cleaned === "~") return "Project";
  const segments = cleaned.split(/[\\/]/u).filter(Boolean);
  return segments.at(-1) ?? "Project";
}

export function basenameStartsWithDot(pathValue: string): boolean {
  const trimmed = pathValue.trim();
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) return false;
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const segment = lastSep === -1 ? trimmed : trimmed.slice(lastSep + 1);
  return segment.startsWith(".");
}

export function getParentDirectory(dirPath: string): string | null {
  const cleaned = stripTrailingSlashes(dirPath);
  if (
    cleaned.length === 0 ||
    cleaned === "/" ||
    cleaned === "~" ||
    /^[A-Za-z]:[\\/]?$/u.test(cleaned)
  ) {
    return null;
  }
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  if (lastSep <= 0) {
    return cleaned.startsWith("/") ? "/" : null;
  }
  const parent = cleaned.slice(0, lastSep);
  if (/^[A-Za-z]:$/u.test(parent)) {
    return `${parent}\\`;
  }
  return parent.length > 0 ? parent : "/";
}

export function buildPathBreadcrumbs(dirPath: string): ReadonlyArray<PathBreadcrumbSegment> {
  const cleaned = stripTrailingSlashes(dirPath);
  if (cleaned.length === 0 || cleaned === "~") {
    return [{ label: "~", path: "~" }];
  }
  if (cleaned === "/") {
    return [{ label: "/", path: "/" }];
  }
  const homeMatch = HOME_ROOT_PATTERN.exec(cleaned);
  if (homeMatch && homeMatch[1]) {
    const homeRoot = homeMatch[1];
    const segments: PathBreadcrumbSegment[] = [{ label: "~", path: homeRoot }];
    const tail = homeMatch[2] ?? "";
    let acc = homeRoot;
    for (const part of tail.split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  if (cleaned.startsWith("~/")) {
    const segments: PathBreadcrumbSegment[] = [{ label: "~", path: "~" }];
    let acc = "~";
    for (const part of cleaned.slice(2).split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  if (cleaned.startsWith("/")) {
    const segments: PathBreadcrumbSegment[] = [{ label: "/", path: "/" }];
    let acc = "";
    for (const part of cleaned.slice(1).split("/").filter(Boolean)) {
      acc = `${acc}/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  const parts = cleaned.split(/[\\/]/u).filter(Boolean);
  const sep = cleaned.includes("\\") ? "\\" : "/";
  const segments: PathBreadcrumbSegment[] = [];
  let acc = "";
  for (const part of parts) {
    acc = acc.length === 0 ? part : `${acc}${sep}${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function joinPathDisplay(parent: string, child: string): string {
  const base = stripTrailingSlashes(parent);
  if (base.length === 0) return child;
  if (base === "/") return `/${child}`;
  return `${base}/${child}`;
}

export function inferRepoNameFromRemote(remote: string): string {
  const trimmed = remote.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length === 0) return "";
  const scpMatch = /^[^\s@]+@[^\s:]+:(.+)$/u.exec(trimmed);
  const rawPath = scpMatch?.[1] ?? trimmed;
  const withoutQuery = rawPath.split(/[?#]/u)[0] ?? rawPath;
  const lastSegment = withoutQuery.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
  return lastSegment.replace(/\.git$/i, "");
}

export function cloneStageLabel(stage: WireProjectCloneSnapshot["stage"], t: Translator): string {
  switch (stage) {
    case "connecting":
      return t("Connecting");
    case "counting":
      return t("Counting objects");
    case "receiving":
      return t("Receiving objects");
    case "resolving":
      return t("Resolving deltas");
    case "checkout":
      return t("Checking out files");
  }
}

export function clonePhaseLabel(phase: WireProjectCloneSnapshot["phase"], t: Translator): string {
  switch (phase) {
    case "running":
      return t("running");
    case "done":
      return t("done");
    case "failed":
      return t("failed");
    case "cancelled":
      return t("cancelled");
  }
}

export function clonePhaseBadgeClass(phase: WireProjectCloneSnapshot["phase"]): string {
  if (phase === "running") {
    return "bg-[var(--status-working-surface)] text-[var(--status-working)]";
  }
  if (phase === "done") {
    return "bg-[var(--status-success-surface)] text-[var(--status-success)]";
  }
  if (phase === "failed") {
    return "bg-[var(--status-failed-surface)] text-[var(--status-failed)]";
  }
  return "bg-[var(--surface-chip)] text-[var(--ink-secondary)]";
}

/** Ctrl/Cmd+Enter submits a step; Backspace outside a control goes back. */
export function handleStepKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  onSubmit: () => void,
  onBack: () => void,
): void {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    onSubmit();
    return;
  }
  if (
    event.key === "Backspace" &&
    event.target instanceof HTMLElement &&
    !event.target.closest("button, a, input, textarea, select")
  ) {
    event.preventDefault();
    onBack();
  }
}

export function buildFooterHints({
  view,
  hasNewProjectWarning,
  hasActiveClone,
  hasResolvedGithubRepo,
  t,
}: {
  readonly view: ModalView;
  readonly hasNewProjectWarning: boolean;
  readonly hasActiveClone: boolean;
  readonly hasResolvedGithubRepo: boolean;
  readonly t: Translator;
}): ReadonlyArray<FooterHint> {
  if (view === "sources") {
    return [
      { keycap: "↑↓", label: t("Navigate") },
      { keycap: "Enter", label: t("Select") },
      { keycap: "Esc", label: t("Close") },
    ];
  }
  if (view === "local") {
    return [
      { keycap: "↑↓", label: t("Navigate") },
      { keycap: "Enter", label: t("Open") },
      { keycap: "Backspace", label: t("Up") },
      { keycap: "Ctrl+Enter", label: t("Add") },
      { keycap: "Esc", label: t("Close") },
    ];
  }
  if (view === "new") {
    return hasNewProjectWarning
      ? [{ keycap: "Enter / Esc", label: t("Done") }]
      : [
          { keycap: "Ctrl+Enter", label: t("Create") },
          { keycap: "Esc", label: t("Close") },
        ];
  }
  if (hasActiveClone) {
    return [{ keycap: "Esc", label: t("Close") }];
  }
  if (view === "github" && !hasResolvedGithubRepo) {
    return [
      { keycap: "Enter", label: t("Look up") },
      { keycap: "Esc", label: t("Close") },
    ];
  }
  return [
    { keycap: "Ctrl+Enter", label: t("Clone") },
    { keycap: "Esc", label: t("Close") },
  ];
}
