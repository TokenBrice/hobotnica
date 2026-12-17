import type { WireOrchestrationProjectShell } from "@hobotnica/contracts/cockpitWireTypes";
import { useState } from "react";

import {
  getProjectFaviconKey,
  refreshProjectFavicon,
  useProjectFaviconState,
} from "../state/projectFaviconCache.ts";
import { ProjectMonogram } from "./ProjectMonogram.tsx";

export type ProjectFaviconProject = Pick<
  WireOrchestrationProjectShell,
  "title" | "workspaceRoot" | "faviconPath" | "projectIcon"
>;

export interface ProjectFaviconProps {
  readonly project?: ProjectFaviconProject | null | undefined;
  readonly title?: string | undefined;
  readonly size?: "xs" | "sm" | "md" | undefined;
  readonly className?: string | undefined;
}

const SIZE_CLASSES: Readonly<Record<"xs" | "sm" | "md", string>> = {
  xs: "h-3.5 w-3.5",
  sm: "h-4 w-4",
  md: "h-5 w-5",
};

const RADIUS_CLASSES: Readonly<Record<"xs" | "sm" | "md", string>> = {
  xs: "rounded-[4px]",
  sm: "rounded-[4px]",
  md: "rounded-[5px]",
};

interface DisplayedFavicon {
  readonly key: string;
  readonly url: string;
  readonly revision: number;
}

interface FaviconErrorState {
  readonly key: string;
  readonly failedRevision: number;
}

export function ProjectFavicon({ project, title, size = "sm", className }: ProjectFaviconProps) {
  const hasExplicitIcon = project?.projectIcon != null;
  const faviconState = useProjectFaviconState(hasExplicitIcon ? null : project);
  const [displayed, setDisplayed] = useState<DisplayedFavicon | null>(null);
  const [errorState, setErrorState] = useState<FaviconErrorState | null>(null);

  const resolvedTitle = project?.title ?? title ?? "";
  const monogramSize = size === "md" ? "md" : "sm";
  const xsOverrideClass = size === "xs" ? "h-3.5! w-3.5!" : undefined;

  if (hasExplicitIcon) {
    const delegatedClass =
      xsOverrideClass && className
        ? `${xsOverrideClass} ${className}`
        : (xsOverrideClass ?? className);
    return (
      <ProjectMonogram
        title={resolvedTitle}
        projectIcon={project.projectIcon}
        size={monogramSize}
        className={delegatedClass}
      />
    );
  }

  const projectKey =
    project != null ? getProjectFaviconKey(project.workspaceRoot, project.faviconPath) : "";
  const failedRevision = errorState?.key === projectKey ? errorState.failedRevision : null;
  const candidateUrl = faviconState.revision !== failedRevision ? faviconState.url : null;
  const displayedForProject =
    !faviconState.missing && displayed !== null && displayed.key === projectKey ? displayed : null;
  const isReady = displayedForProject !== null;
  const needsPreload =
    candidateUrl !== null &&
    (displayedForProject === null || displayedForProject.url !== candidateUrl);

  const handleImageError = (failedUrl: string, failedRev: number, clearDisplayed: boolean) => {
    setErrorState({ key: projectKey, failedRevision: failedRev });
    if (clearDisplayed) {
      setDisplayed((current) =>
        current !== null && current.key === projectKey && current.url === failedUrl
          ? null
          : current,
      );
    }
    if (failedRevision === null && project?.workspaceRoot) {
      refreshProjectFavicon(project.workspaceRoot, project.faviconPath);
    }
  };

  const containerClass = className
    ? `inline-flex ${SIZE_CLASSES[size]} shrink-0 items-center justify-center ${className}`
    : `inline-flex ${SIZE_CLASSES[size]} shrink-0 items-center justify-center`;

  return (
    <span
      aria-hidden="true"
      data-slot="project-favicon"
      data-state={isReady ? "ready" : "fallback"}
      className={containerClass}
    >
      {displayedForProject !== null ? (
        <img
          src={displayedForProject.url}
          alt=""
          className={`h-full w-full ${RADIUS_CLASSES[size]} object-contain`}
          onError={() =>
            handleImageError(displayedForProject.url, displayedForProject.revision, true)
          }
        />
      ) : (
        <ProjectMonogram title={resolvedTitle} size={monogramSize} className={xsOverrideClass} />
      )}
      {needsPreload ? (
        <img
          key={`${candidateUrl}#${faviconState.revision}`}
          src={candidateUrl}
          alt=""
          className="hidden"
          onLoad={() => {
            setDisplayed({
              key: projectKey,
              url: candidateUrl,
              revision: faviconState.revision,
            });
            setErrorState(null);
          }}
          onError={() => handleImageError(candidateUrl, faviconState.revision, false)}
        />
      ) : null}
    </span>
  );
}
