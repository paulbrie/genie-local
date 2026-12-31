"use client";

import { createContext, useContext } from "react";

/**
 * Opens a staffer's details in the thread's right column (staff-details.tsx): by the name the thread has it under. Given by
 * the thread's view (chat-view.tsx) to the pinned "Staff at work", the timeline and the staff terminal; absent (a no-op)
 * where nothing shows the column.
 */
export const StaffOpenContext = createContext<((name: string) => void) | null>(null);

export const useOpenStaff = () => useContext(StaffOpenContext);
