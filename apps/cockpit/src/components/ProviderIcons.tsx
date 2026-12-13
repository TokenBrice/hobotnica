import { useId } from "react";

import { resolveProviderVisualMeta, type CanonicalProviderKey } from "../state/providerOptions.ts";

const ANTIGRAVITY_ARCH_PATH =
  "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z";

export interface VectorIconProps {
  readonly size?: number | undefined;
  readonly className?: string | undefined;
  readonly colored?: boolean | undefined;
}

export interface ProviderIconProps extends VectorIconProps {
  readonly provider: string | null | undefined;
  readonly providerName?: string | null | undefined;
}

export function iconClassName(className: string | undefined): string {
  return className ? `shrink-0 ${className}` : "shrink-0";
}

export function resolveProviderIconKey(
  provider: string | null | undefined,
  providerName?: string | null | undefined,
): CanonicalProviderKey | "custom" {
  const fromProvider = resolveProviderVisualMeta(provider).key;
  if (fromProvider !== "custom") return fromProvider;
  if (providerName) {
    return resolveProviderVisualMeta(providerName).key;
  }
  return "custom";
}

export function CodexIcon({ size = 14, className, colored = true }: VectorIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="100 100 411 411"
      preserveAspectRatio="xMidYMid"
      fill={colored ? "var(--provider-codex)" : "currentColor"}
      aria-hidden="true"
      data-provider-icon="codex"
      className={iconClassName(className)}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z"
      />
    </svg>
  );
}

export function ClaudeIcon({ size = 14, className, colored = true }: VectorIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 256 257"
      preserveAspectRatio="xMidYMid"
      fill={colored ? "var(--provider-claude)" : "currentColor"}
      aria-hidden="true"
      data-provider-icon="claude"
      className={iconClassName(className)}
    >
      <path d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z" />
    </svg>
  );
}

export function AntigravityIcon({
  size = 14,
  className,
  colored = true,
  luminous = false,
}: VectorIconProps & {
  /** Traces the arch with a token-tinted rim; overdrive and Caelestia light it via CSS too. */
  readonly luminous?: boolean;
}) {
  const uid = useId();
  if (!colored) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="14 14 152 152"
        fill="currentColor"
        aria-hidden="true"
        data-provider-icon="gemini"
        className={iconClassName(className)}
      >
        <path d={ANTIGRAVITY_ARCH_PATH} />
      </svg>
    );
  }
  const clipId = `${uid}-ag-c`;
  const greenId = `${uid}-ag-g`;
  const redId = `${uid}-ag-r`;
  const yellowId = `${uid}-ag-y`;
  const blueId = `${uid}-ag-b`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="14 14 152 152"
      fill="none"
      aria-hidden="true"
      data-provider-icon="gemini"
      data-luminous={luminous ? "true" : undefined}
      className={iconClassName(className)}
    >
      <defs>
        <clipPath id={clipId}>
          <path d={ANTIGRAVITY_ARCH_PATH} />
        </clipPath>
        <radialGradient id={greenId} cx="44" cy="70" r="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00B95C" />
          <stop offset="55%" stopColor="#00B95C" stopOpacity="0.7" />
          <stop offset="100%" stopColor="#00B95C" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={redId} cx="116" cy="48" r="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FC413D" />
          <stop offset="52%" stopColor="#FC413D" stopOpacity="0.72" />
          <stop offset="100%" stopColor="#FC413D" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={yellowId} cx="78" cy="30" r="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFE432" />
          <stop offset="48%" stopColor="#FBBC04" stopOpacity="0.88" />
          <stop offset="100%" stopColor="#FBBC04" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={blueId} cx="90" cy="102" r="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3186FF" stopOpacity="0.92" />
          <stop offset="55%" stopColor="#3186FF" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#3186FF" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect x="14" y="14" width="152" height="152" fill="#3186FF" />
        <rect x="14" y="14" width="152" height="152" fill={`url(#${greenId})`} />
        <rect x="14" y="14" width="152" height="152" fill={`url(#${redId})`} />
        <rect x="14" y="14" width="152" height="152" fill={`url(#${yellowId})`} />
        <rect x="14" y="14" width="152" height="152" fill={`url(#${blueId})`} />
      </g>
      <path
        data-mark-rim=""
        d={ANTIGRAVITY_ARCH_PATH}
        fill="none"
        stroke={luminous ? "var(--provider-gemini)" : "none"}
        strokeOpacity={0.85}
        strokeWidth={6}
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function GlmIcon({ size = 14, className, colored = true }: VectorIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={colored ? "var(--provider-glm)" : "currentColor"}
      aria-hidden="true"
      data-provider-icon="glm"
      className={iconClassName(className)}
    >
      <path d="M4.75 4h14.5a.75.75 0 0 1 .75.75v2.1a1 1 0 0 1-.33.74L9.35 16.8h9.9a.75.75 0 0 1 .75.75v1.7a.75.75 0 0 1-.75.75H4.75a.75.75 0 0 1-.75-.75v-2.1a1 1 0 0 1 .33-.74L14.65 7.2h-9.9A.75.75 0 0 1 4 6.45v-1.7A.75.75 0 0 1 4.75 4Z" />
    </svg>
  );
}

export function GrokIcon({ size = 14, className, colored = true }: VectorIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={colored ? "var(--provider-grok)" : "currentColor"}
      aria-hidden="true"
      data-provider-icon="grok"
      className={iconClassName(className)}
    >
      <path d="M9.26905 15.284L17.2479 9.36086C17.6391 9.07047 18.1981 9.18374 18.3845 9.63478C19.3655 12.0135 18.9272 14.8721 16.9755 16.8349C15.0238 18.7976 12.3082 19.228 9.8261 18.2477L7.1146 19.5102C11.0037 22.1834 15.7263 21.5223 18.6774 18.5525C21.0182 16.1985 21.7432 12.9897 21.0653 10.0961L21.0714 10.1023C20.0884 5.85143 21.3131 4.15233 23.8218 0.677913C23.8812 0.595532 23.9406 0.513151 24 0.428711L20.6987 3.74866V3.73836L9.267 15.2861" />
      <path d="M7.62249 16.7237C4.83113 14.0422 5.3124 9.89222 7.69417 7.49905C9.45541 5.72786 12.341 5.00497 14.86 6.06768L17.5653 4.81138C17.0779 4.45714 16.4533 4.07613 15.7365 3.80839C12.4966 2.46764 8.6178 3.13492 5.98413 5.78141C3.45081 8.32904 2.65415 12.2463 4.02219 15.5889C5.04412 18.0871 3.36889 19.8541 1.68137 21.6377C1.08337 22.2699 0.483318 22.9022 0 23.5716L7.62045 16.7257" />
    </svg>
  );
}

export function DeepSeekIcon({ size = 14, className, colored = true }: VectorIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={colored ? "var(--provider-deepseek)" : "currentColor"}
      aria-hidden="true"
      data-provider-icon="deepseek"
      className={iconClassName(className)}
    >
      <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" />
    </svg>
  );
}

export function GenericProviderIcon({ size = 14, className, colored = true }: VectorIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={colored ? "var(--ink-secondary)" : "currentColor"}
      aria-hidden="true"
      data-provider-icon="custom"
      className={iconClassName(className)}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 2.5 20.2 7.25v9.5L12 21.5l-8.2-4.75v-9.5L12 2.5Zm0 2.6L6.05 8.55v6.9L12 18.9l5.95-3.45v-6.9L12 5.1Zm0 3.4a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7Z"
      />
    </svg>
  );
}

export function ProviderIcon({
  provider,
  providerName,
  size = 14,
  colored = true,
  className,
}: ProviderIconProps) {
  const key = resolveProviderIconKey(provider, providerName);
  switch (key) {
    case "codex":
      return <CodexIcon size={size} colored={colored} className={className} />;
    case "claude":
      return <ClaudeIcon size={size} colored={colored} className={className} />;
    case "gemini":
      return <AntigravityIcon size={size} colored={colored} className={className} />;
    case "glm":
      return <GlmIcon size={size} colored={colored} className={className} />;
    case "grok":
      return <GrokIcon size={size} colored={colored} className={className} />;
    case "deepseek":
      return <DeepSeekIcon size={size} colored={colored} className={className} />;
    case "custom":
      return <GenericProviderIcon size={size} colored={colored} className={className} />;
  }
}
