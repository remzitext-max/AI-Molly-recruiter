import { describe, expect, it } from "vitest";
import { peopleOf } from "../src/lib/arrivals-report";

describe("weekly arrivals", () => {
  it("counts a team pair as two drivers", () => {
    expect(peopleOf("Calkum April")).toBe(1);
    expect(peopleOf("Brianna Langan and Raphy Hilario")).toBe(2);
    expect(peopleOf("Swinford Lindsey / Swinford JohnThomas")).toBe(2);
  });
});
