"use client";

import { Crown } from "lucide-react";

import { CHIEF_TITLE } from "@/lib/chief-of-staff";

import "./chief-of-staff.css";

/**
 * The crown beside the Chief of Staff's name where terminals are listed to pick from, past the sidebar's own row
 * (chief-of-staff-row.tsx): Home's Terminals widget, the Terminals page, a ticket's Delegate to, the phone's switcher.
 */
export function ChiefMark() {
  return (
    <span className="cos-mark" title={CHIEF_TITLE}>
      <Crown aria-label={CHIEF_TITLE} />
    </span>
  );
}
