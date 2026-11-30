import { describe as d2, it as i2, expect as e2 } from "vitest";
import { cleanUnanswered } from "@/lib/transcript-extract";
d2("cleanUnanswered", () => {
  i2("drops questions Crystal never asks", () => {
    e2(cleanUnanswered("cdl_class, med_card_expiry, endorsements, equipment_experience")).toBeUndefined();
    e2(cleanUnanswered("home time, cdl_class, start date")).toBe("home time, start date");
  });
});
