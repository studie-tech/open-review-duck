import { ImageResponse } from "next/og";

import {
  BRAND_IMAGE_COLORS,
  BRAND_MARK_DATA_URL,
  SOCIAL_IMAGE,
} from "~/lib/brand-image";

export const dynamic = "force-static";

/** Renders the social preview card shared links show for the hosted site. */
export function GET() {
  const colors = BRAND_IMAGE_COLORS;
  return new ImageResponse(
    <div
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        width: "100%",
        height: "100%",
        padding: "72px 80px",
        overflow: "hidden",
        background: colors.background,
        color: colors.text,
      }}
    >
      <div
        style={{
          position: "absolute",
          top: -260,
          right: -200,
          width: 560,
          height: 560,
          borderRadius: 9999,
          background: colors.accent,
          opacity: 0.85,
        }}
      />
      <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
        {/* biome-ignore lint/performance/noImgElement: ImageResponse renders plain elements, not next/image. */}
        <img src={BRAND_MARK_DATA_URL} width={84} height={84} alt="" />
        <span style={{ fontSize: 40, letterSpacing: -1 }}>ReviewDuck.ai</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            maxWidth: 900,
            fontSize: 76,
            lineHeight: 1.02,
            letterSpacing: -3,
          }}
        >
          <span>Make code review feel like&nbsp;</span>
          <span style={{ color: colors.accent }}>working it out together.</span>
        </div>
        <span style={{ fontSize: 30, color: colors.muted }}>
          Human-centric pull request review for GitHub, GitLab, and Azure
          DevOps.
        </span>
      </div>
    </div>,
    { width: SOCIAL_IMAGE.width, height: SOCIAL_IMAGE.height },
  );
}
