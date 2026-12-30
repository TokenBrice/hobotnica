/** Decorative circuit traces behind a rail header. */
export function RailTraces({ className }: { readonly className: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 86 24"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path d="M0 7H24L35 18H62L78 2" opacity=".42" />
      <path d="M4 12H23L32 21H66L81 6" />
      <path d="M23 3H41L48 10H61L65 6" stroke="var(--accent-brand)" />
      <path d="M8 4h7m35 10h12m5 6 12-12" strokeWidth="2.5" opacity=".4" />
      <circle cx="4" cy="12" r="2.5" fill="currentColor" />
      <circle cx="65" cy="6" r="2.5" fill="var(--accent-brand)" stroke="none" />
    </svg>
  );
}
