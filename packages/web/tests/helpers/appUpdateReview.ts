import { fireEvent, screen, within } from "@testing-library/react";

/**
 * An installed App's update that waits (App detail v6, D17): its banner, then
 * Review pressed, the review dialog (where Approve update is).
 */
export async function openAppUpdateReview(label = "Review update"): Promise<HTMLElement> {
  const banner = await screen.findByTestId("app-update-pending");
  fireEvent.click(within(banner).getByRole("button", { name: label }));
  return screen.findByTestId("app-update-review");
}
