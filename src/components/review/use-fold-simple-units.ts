"use client";

import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "reviewduck:fold-simple-units";

/** Shares and remembers whether simple units start folded in every file. */
export function useFoldSimpleUnits() {
  const [foldSimpleUnits, setFoldSimpleUnits] = useState(false);
  useEffect(() => {
    try {
      setFoldSimpleUnits(window.localStorage.getItem(STORAGE_KEY) === "true");
    } catch {
      // Restricted storage still leaves the toggle usable for this workspace.
    }
  }, []);
  const changeFoldSimpleUnits = useCallback((folded: boolean) => {
    setFoldSimpleUnits(folded);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(folded));
    } catch {
      // The choice still holds until the workspace closes.
    }
  }, []);
  return { foldSimpleUnits, changeFoldSimpleUnits };
}
