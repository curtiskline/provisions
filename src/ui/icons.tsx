// Inline SVG icons. Decorative: the control that holds one carries the accessible name.
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function Icon({ children, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {children}
    </svg>
  );
}

export const PlusIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);

export const BackIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M15 5l-7 7 7 7" />
  </Icon>
);

export const CloseIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Icon>
);

export const CheckIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Icon>
);

export const AlertIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 4l9 16H3z" />
    <path d="M12 10v4M12 17.2v.1" />
  </Icon>
);

/** A gear: sliders read as "filters", and this opens the settings. */
export const SettingsIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M10.2 5.1l.3-2.6h3l.3 2.6 1.8.8 2-1.7 2.2 2.2-1.7 2.1.8 1.7 2.6.3v3l-2.6.3-.8 1.7 1.7 2.1-2.2 2.2-2-1.7-1.8.8-.3 2.6h-3l-.3-2.6-1.7-.8-2.1 1.7-2.2-2.2 1.7-2.1-.8-1.7-2.6-.3v-3l2.6-.3.8-1.8-1.7-2 2.2-2.2 2 1.7z" />
    <circle cx="12" cy="12" r="3" />
  </Icon>
);

/** The iPhone share glyph: a box with an arrow leaving it. */
export const ShareIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 15V4M8.5 7.5L12 4l3.5 3.5" />
    <path d="M7 10H6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" />
  </Icon>
);

export const SpinnerIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 3a9 9 0 1 0 9 9" className="origin-center animate-spin" />
  </Icon>
);

export const EditIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M4 20l1-4L16.5 4.5a2 2 0 0 1 3 3L8 19z" />
    <path d="M14.5 6.5l3 3" />
  </Icon>
);
