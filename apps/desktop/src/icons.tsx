// Small line icons (24×24, stroke = currentColor), drawn for the sidebar and item avatars.

import type { ReactNode } from "react";

type IconProps = { size?: number; className?: string };

function Svg({ size = 16, className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className={`icon ${className ?? ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const IconAll = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="3" width="7" height="7" rx="1.5" />
    <rect x="14" y="3" width="7" height="7" rx="1.5" />
    <rect x="3" y="14" width="7" height="7" rx="1.5" />
    <rect x="14" y="14" width="7" height="7" rx="1.5" />
  </Svg>
);

export const IconStar = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 16.9l-5.3 2.7 1-5.8-4.2-4.1 5.9-.9z" />
  </Svg>
);

export const IconKey = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="15" r="4" />
    <path d="M10.8 12.2L19 4" />
    <path d="M16 7l2.5 2.5" />
    <path d="M14 9l2 2" />
  </Svg>
);

export const IconNote = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
    <path d="M9 13h6M9 17h4" />
  </Svg>
);

export const IconCard = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="5" width="19" height="14" rx="2" />
    <path d="M2.5 10h19" />
    <path d="M6 15h4" />
  </Svg>
);

export const IconIdentity = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="4.5" width="19" height="15" rx="2" />
    <circle cx="9" cy="11" r="2.3" />
    <path d="M5.5 16.5c.7-1.6 2-2.4 3.5-2.4s2.8.8 3.5 2.4" />
    <path d="M15 10h3.5M15 13.5h3.5" />
  </Svg>
);

export const IconTag = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 4L7 20M17 4l-2 16M4.5 9h16M3.5 15h16" />
  </Svg>
);

export const IconShield = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.3-7.5 9.5-4.3-1.2-7.5-4.9-7.5-9.5V6z" />
    <path d="M8.8 12.2l2.2 2.2 4.3-4.4" />
  </Svg>
);

export const IconTrash = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 7h16" />
    <path d="M9.5 7V4.5h5V7" />
    <path d="M6 7l1 13h10l1-13" />
    <path d="M10 11v5.5M14 11v5.5" />
  </Svg>
);

export const IconSettings = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
  </Svg>
);

export const IconLock = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
    <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
  </Svg>
);

export const IconFingerprint = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 6.2A8 8 0 0 1 20 12v1.5" />
    <path d="M4 12a8 8 0 0 1 .9-3.7" />
    <path d="M7.5 18.5A13 13 0 0 0 8.5 12a3.5 3.5 0 0 1 7 0v1" />
    <path d="M12 12v1.5a17 17 0 0 1-2 7.5" />
    <path d="M15.5 16.5a20 20 0 0 1-1.3 4" />
    <path d="M4.5 16.5a11 11 0 0 0 .5-2.5" />
    <path d="M19.6 16.8a24 24 0 0 1-.6 2.7" />
  </Svg>
);

export const IconEye = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="3" />
  </Svg>
);

export const IconEyeOff = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.9 5.7A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4" />
    <path d="M6.6 6.6C4 8.3 2.5 12 2.5 12S6 18.5 12 18.5a9.4 9.4 0 0 0 5.4-1.6" />
    <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    <path d="M3 3l18 18" />
  </Svg>
);

// Card artwork for bank-card avatars: a network badge when the number tells us the network,
// otherwise a generic card. Drawn here (simple shapes and text), not copied logo files.
export function CardArt({ brand, size = 32 }: { brand?: string | null; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 32 32", "aria-hidden": true } as const;
  const text = (t: string, fill: string, fs: number, extra: Record<string, string | number> = {}) => (
    <text
      x="16"
      y="16"
      textAnchor="middle"
      dominantBaseline="central"
      fontFamily="Helvetica Neue, Arial, sans-serif"
      fontWeight={800}
      fontSize={fs}
      fill={fill}
      {...extra}
    >
      {t}
    </text>
  );
  switch (brand) {
    case "visa":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#1434CB" />
          {text("VISA", "#fff", 10.5, { fontStyle: "italic", letterSpacing: -0.3 })}
        </svg>
      );
    case "mastercard":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#1f1f1f" />
          <circle cx="12.5" cy="16" r="7" fill="#EB001B" />
          <circle cx="19.5" cy="16" r="7" fill="#F79E1B" fillOpacity="0.9" />
        </svg>
      );
    case "unionpay":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#fff" stroke="#e3e5ea" />
          <path d="M6 8h8l-3 16H3z" fill="#E21836" />
          <path d="M13 8h8l-3 16h-8z" fill="#00447C" />
          <path d="M20 8h8l-3 16h-8z" fill="#007B84" />
          {text("银联", "#fff", 8.5, { y: 16.5 })}
        </svg>
      );
    case "amex":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#016FD0" />
          {text("AMEX", "#fff", 8.5)}
        </svg>
      );
    case "jcb":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#fff" stroke="#e3e5ea" />
          <rect x="4" y="8" width="8" height="16" rx="3" fill="#0E4C96" />
          <rect x="12" y="8" width="8" height="16" rx="3" fill="#E21836" />
          <rect x="20" y="8" width="8" height="16" rx="3" fill="#007B40" />
          {text("JCB", "#fff", 8)}
        </svg>
      );
    case "discover":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#fff" stroke="#e3e5ea" />
          <circle cx="16" cy="16" r="6" fill="#F58220" />
          {text("DISC", "#231F20", 6, { y: 27 })}
        </svg>
      );
    case "diners":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="7" fill="#0079BE" />
          <circle cx="16" cy="16" r="8" fill="none" stroke="#fff" strokeWidth="2" />
          <path d="M14 11v10M18 11v10" stroke="#fff" strokeWidth="2" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <rect x="1" y="5" width="30" height="22" rx="4" fill="#7cc4fa" />
          <rect x="1" y="9" width="30" height="4" fill="#1f2a37" />
          <rect x="4" y="17" width="12" height="2" rx="1" fill="#2a6fb0" />
          <rect x="4" y="21" width="8" height="1.6" rx="0.8" fill="#2a6fb0" />
          <rect x="21" y="17" width="7" height="6" rx="1.5" fill="#e8f4fe" />
        </svg>
      );
  }
}

// Sidebar icons: small filled, multi-colour glyphs (each entry has its own palette), drawn for
// 100Pass in the spirit of macOS sidebar icons. 20×20 viewBox.
export type NavIconName = "all" | "star" | "login" | "note" | "card" | "identity" | "tag" | "audit" | "trash" | "settings";

export function NavIcon({ name, size = 18 }: { name: NavIconName; size?: number }) {
  const svg = (children: ReactNode) => (
    <svg className="nav-icon" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      {children}
    </svg>
  );
  switch (name) {
    case "all": // a tray with a stack of items
      return svg(
        <>
          <rect x="2" y="3" width="16" height="14" rx="3" fill="#9AA6B8" />
          <rect x="2" y="7" width="16" height="2.6" fill="#5E6B80" />
          <path d="M6 12.4h8" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
        </>,
      );
    case "star":
      return svg(
        <path
          d="M10 1.9l2.45 5 5.5.8-3.98 3.88.94 5.48L10 14.47l-4.91 2.59.94-5.48L2.05 7.7l5.5-.8z"
          fill="#F08A1C"
          stroke="#F08A1C"
          strokeWidth="1"
          strokeLinejoin="round"
        />,
      );
    case "login": // keyhole tile
      return svg(
        <>
          <rect x="2" y="2" width="16" height="16" rx="4" fill="#38C6CF" />
          <circle cx="10" cy="8.3" r="2.6" fill="#0E3B4C" />
          <path d="M8.9 9.6h2.2l.5 4.9H8.4z" fill="#0E3B4C" />
        </>,
      );
    case "note": // ruled notepad
      return svg(
        <>
          <rect x="3.5" y="2" width="13" height="16" rx="2.6" fill="#FFB020" />
          <rect x="3.5" y="2" width="13" height="3.4" rx="1.6" fill="#E88A00" />
          <path d="M6.5 8.6h7M6.5 11.4h7M6.5 14.2h4.5" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
        </>,
      );
    case "card":
      return svg(
        <>
          <rect x="1.5" y="4" width="17" height="12.5" rx="2.6" fill="#4FB3F6" />
          <rect x="1.5" y="6.8" width="17" height="2.6" fill="#1565C0" />
          <rect x="12.4" y="12" width="3.6" height="1.8" rx=".9" fill="#fff" />
        </>,
      );
    case "identity": // badge with a clip
      return svg(
        <>
          <rect x="8" y="1.5" width="4" height="4" rx="1.4" fill="#2E9E6A" />
          <rect x="2" y="4.2" width="16" height="12.8" rx="3" fill="#5CD69B" />
          <circle cx="7" cy="9.6" r="2" fill="#17442F" />
          <path d="M4.3 14.2c.5-1.4 1.5-2.1 2.7-2.1s2.2.7 2.7 2.1z" fill="#17442F" />
          <path d="M11.6 9.4h3.6M11.6 12.4h2.6" stroke="#17442F" strokeWidth="1.4" strokeLinecap="round" />
        </>,
      );
    case "tag":
      return svg(
        <>
          <path d="M2.5 4.2A1.7 1.7 0 0 1 4.2 2.5h5.2c.45 0 .88.18 1.2.5l6.4 6.4a1.7 1.7 0 0 1 0 2.4l-5.2 5.2a1.7 1.7 0 0 1-2.4 0L3 10.6a1.7 1.7 0 0 1-.5-1.2z" fill="#9B7BE8" />
          <circle cx="6.6" cy="6.6" r="1.6" fill="#fff" />
        </>,
      );
    case "audit": // shield with a check
      return svg(
        <>
          <path d="M10 1.8l6.8 2.7v5c0 4.2-2.9 7.5-6.8 8.7-3.9-1.2-6.8-4.5-6.8-8.7v-5z" fill="#34A867" />
          <path d="M6.7 10.1l2.2 2.2 4.4-4.5" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </>,
      );
    case "trash":
      return svg(
        <>
          <rect x="2.8" y="4" width="14.4" height="2.6" rx="1.3" fill="#C9473F" />
          <rect x="7.6" y="2" width="4.8" height="2.6" rx="1" fill="#C9473F" />
          <path d="M4.3 7.4h11.4l-.9 9.1a1.7 1.7 0 0 1-1.7 1.5H6.9a1.7 1.7 0 0 1-1.7-1.5z" fill="#F0645B" />
          <path d="M8.2 10v5M11.8 10v5" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
        </>,
      );
    case "settings": // gear
      return svg(
        <>
          <path
            d="M8.6 1.8h2.8l.45 2.1 1.3.55 1.8-1.18 1.98 1.98-1.18 1.8.55 1.3 2.1.45v2.8l-2.1.45-.55 1.3 1.18 1.8-1.98 1.98-1.8-1.18-1.3.55-.45 2.1H8.6l-.45-2.1-1.3-.55-1.8 1.18-1.98-1.98 1.18-1.8-.55-1.3-2.1-.45V8.6l2.1-.45.55-1.3-1.18-1.8 1.98-1.98 1.8 1.18 1.3-.55z"
            fill="#8A94A6"
          />
          <circle cx="10" cy="10" r="2.7" fill="#fff" />
        </>,
      );
  }
}
