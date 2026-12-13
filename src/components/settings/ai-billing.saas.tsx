"use client";

import { PricingTable, Show } from "@clerk/nextjs";
import { SubscriptionDetailsButton } from "@clerk/nextjs/experimental";
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";

/**
 * Clerk billing controls for the SaaS AI settings page. They live in their
 * own module so the page can load them after first paint: Clerk's billing
 * components bring in the pages-router compatibility layer.
 */
export function ManageSubscriptionButton() {
  return (
    <Show when="signed-in">
      <SubscriptionDetailsButton for="user">
        <Button variant="secondary" className="w-full sm:w-auto">
          Manage subscription <ArrowUpRight className="size-4" />
        </Button>
      </SubscriptionDetailsButton>
    </Show>
  );
}

/** Clerk's plan picker, styled to fill the plans card. */
export function AiPlansPricingTable({ fallback }: { fallback: ReactNode }) {
  return (
    <PricingTable
      for="user"
      highlightedPlan="pro"
      newSubscriptionRedirectUrl="/settings/ai"
      appearance={{
        elements: {
          rootBox: "w-full",
          pricingTable:
            "w-full grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-[repeat(auto-fit,minmax(16rem,1fr))]",
        },
      }}
      fallback={fallback}
    />
  );
}
