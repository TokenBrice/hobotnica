export interface SynapticOctopusMarkProps {
  readonly className?: string | undefined;
}

export function SynapticOctopusMark({ className = "h-7 w-7" }: SynapticOctopusMarkProps) {
  return (
    <svg viewBox="0 0 40 40" fill="none" aria-hidden="true" className={className}>
      <circle
        cx="20"
        cy="20"
        r="18"
        fill="var(--surface-panel)"
        stroke="var(--syn-cyan-border)"
        strokeWidth="1.25"
      />
      <circle
        cx="20"
        cy="20"
        r="14.5"
        stroke="var(--syn-brand-border)"
        strokeWidth="0.8"
        strokeDasharray="2.5 3.5"
      />
      <path
        d="M12.5 18.5C12.5 13.5 15.8 10.5 20 10.5C24.2 10.5 27.5 13.5 27.5 18.5V21.5C27.5 22.8 26.5 23.8 25.2 23.8H14.8C13.5 23.8 12.5 22.8 12.5 21.5V18.5Z"
        fill="var(--surface-canvas)"
        stroke="var(--accent-brand)"
        strokeWidth="1.4"
      />
      <path
        d="M15.8 16.4L18.2 18L15.8 19.6"
        stroke="var(--ink-primary)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line
        x1="21.2"
        y1="19.6"
        x2="24.4"
        y2="19.6"
        stroke="var(--syn-cyan)"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path
        d="M14.5 24.2C14.5 26.8 12.2 27.5 11.4 29.8"
        stroke="var(--provider-claude)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M17.2 24.2C17.2 27.4 15.8 29 15.6 31.2"
        stroke="var(--provider-gemini)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M20 24.2V31.6"
        stroke="var(--provider-codex)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M22.8 24.2C22.8 27.4 24.2 29 24.4 31.2"
        stroke="var(--provider-glm)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M25.5 24.2C25.5 26.8 27.8 27.5 28.6 29.8"
        stroke="var(--provider-grok)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
