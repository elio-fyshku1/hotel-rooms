"use client";
/**
 * "Raporti" button on History -> Turnet: opens the shift report of any recent
 * shift (admin), where payments can be moved to the shift that took the money.
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ShiftSummary } from "@/lib/shifts";
import ShiftDialog from "@/components/dashboard/ShiftDialog";

interface ShiftReportButtonProps {
  shift: ShiftSummary;
  currency: string;
  timezone: string;
}

export default function ShiftReportButton({ shift, currency, timezone }: ShiftReportButtonProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn sm" onClick={() => setOpen(true)}>
        Raporti
      </button>
      {open && (
        <ShiftDialog
          shift={shift}
          isAdmin
          currency={currency}
          timezone={timezone}
          now={Date.now()}
          onClose={() => setOpen(false)}
          onChanged={() => router.refresh()} // new totals for every shift on the page
        />
      )}
    </>
  );
}
