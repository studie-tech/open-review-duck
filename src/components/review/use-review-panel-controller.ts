"use client";

import { useEffect, useState } from "react";
import {
  REVIEW_INSIGHTS_PANEL_WIDTHS,
  REVIEW_PATH_PANEL_WIDE_QUERY,
  REVIEW_PATH_PANEL_WIDTHS,
} from "./review-panel-resize-handle";

/**
 * Width from which the changed-files or review-path panel stays docked.
 *
 * Navigation docks before AI assistance: the tree is how a reviewer moves
 * through the change, while AI assistance is opened on demand.
 */
export const REVIEW_PATH_PANEL_PERSISTENT_QUERY = "(min-width: 1280px)";

/** Width from which AI assistance stays docked beside the code. */
export const REVIEW_INSIGHTS_PANEL_PERSISTENT_QUERY = "(min-width: 1536px)";

/** Owns responsive drawer and persistent-column state for both side panels. */
export function useReviewPanelController() {
  const [pathPanelOpen, setPathPanelOpen] = useState(false);
  const [pathPanelCollapsed, setPathPanelCollapsed] = useState(false);
  const [pathPanelWidth, setPathPanelWidth] = useState<number>(
    REVIEW_PATH_PANEL_WIDTHS.default,
  );
  // The width the path starts at, and returns to when its handle is reset.
  const [pathPanelStartWidth, setPathPanelStartWidth] = useState<number>(
    REVIEW_PATH_PANEL_WIDTHS.default,
  );
  const [insightsPanelOpen, setInsightsPanelOpen] = useState(false);
  const [insightsPanelCollapsed, setInsightsPanelCollapsed] = useState(false);
  const [insightsPanelWidth, setInsightsPanelWidth] = useState<number>(
    REVIEW_INSIGHTS_PANEL_WIDTHS.default,
  );

  // The server renders the narrow default, so a wide screen widens the path
  // after hydration, and only while the reviewer has not sized it themselves.
  useEffect(() => {
    if (!window.matchMedia?.(REVIEW_PATH_PANEL_WIDE_QUERY).matches) return;
    setPathPanelStartWidth(REVIEW_PATH_PANEL_WIDTHS.wide);
    setPathPanelWidth((current) =>
      current === REVIEW_PATH_PANEL_WIDTHS.default
        ? REVIEW_PATH_PANEL_WIDTHS.wide
        : current,
    );
  }, []);

  /** Shows the review path as a drawer or desktop column. */
  function showPathPanel() {
    setPathPanelCollapsed(false);
    if (!window.matchMedia(REVIEW_PATH_PANEL_PERSISTENT_QUERY).matches) {
      setInsightsPanelOpen(false);
      setPathPanelOpen(true);
    }
  }

  /** Hides the review-path drawer or collapses its desktop column. */
  function hidePathPanel() {
    setPathPanelOpen(false);
    if (window.matchMedia(REVIEW_PATH_PANEL_PERSISTENT_QUERY).matches) {
      setPathPanelCollapsed(true);
    }
  }

  /** Toggles the review-path panel for the active responsive layout. */
  function togglePathPanel() {
    if (window.matchMedia(REVIEW_PATH_PANEL_PERSISTENT_QUERY).matches) {
      setPathPanelOpen(false);
      setPathPanelCollapsed((current) => !current);
      return;
    }
    if (pathPanelOpen) setPathPanelOpen(false);
    else showPathPanel();
  }

  /** Shows AI assistance as a drawer or desktop column. */
  function showInsightsPanel() {
    setInsightsPanelCollapsed(false);
    if (!window.matchMedia(REVIEW_INSIGHTS_PANEL_PERSISTENT_QUERY).matches) {
      setPathPanelOpen(false);
      setInsightsPanelOpen(true);
    }
  }

  /** Hides the AI drawer or collapses its desktop column. */
  function hideInsightsPanel() {
    setInsightsPanelOpen(false);
    if (window.matchMedia(REVIEW_INSIGHTS_PANEL_PERSISTENT_QUERY).matches) {
      setInsightsPanelCollapsed(true);
    }
  }

  /** Toggles AI assistance for the active responsive layout. */
  function toggleInsightsPanel() {
    if (window.matchMedia(REVIEW_INSIGHTS_PANEL_PERSISTENT_QUERY).matches) {
      setInsightsPanelOpen(false);
      setInsightsPanelCollapsed((current) => !current);
      return;
    }
    if (insightsPanelOpen) setInsightsPanelOpen(false);
    else {
      setPathPanelOpen(false);
      setInsightsPanelOpen(true);
    }
  }

  return {
    hideInsightsPanel,
    hidePathPanel,
    insightsPanelCollapsed,
    insightsPanelOpen,
    insightsPanelWidth,
    pathPanelCollapsed,
    pathPanelOpen,
    pathPanelStartWidth,
    pathPanelWidth,
    setInsightsPanelCollapsed,
    setInsightsPanelOpen,
    setInsightsPanelWidth,
    setPathPanelCollapsed,
    setPathPanelOpen,
    setPathPanelWidth,
    showInsightsPanel,
    showPathPanel,
    toggleInsightsPanel,
    togglePathPanel,
  };
}
