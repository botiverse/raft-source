import { act, fireEvent, screen } from "@testing-library/react";

/**
 * "+ Add app" is a menu (Explore apps / Install from a share link / Build your own / Connect with an MCP URL).
 * Opens it and picks one; the menu is a Base UI menu, so it is opened from the keyboard as a person would.
 */
export async function chooseRegisterAppMenuItem(item: "explore" | "share-link" | "build" | "mcp-server"): Promise<void> {
  const trigger = await screen.findByTestId("register-app-menu-trigger");
  await act(async () => {
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
  });
  fireEvent.click(await screen.findByTestId(`register-app-${item}`));
}
