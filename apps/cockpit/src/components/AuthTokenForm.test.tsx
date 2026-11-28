import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";

import { AuthTokenForm } from "./AuthTokenForm.tsx";

it("points to the local owner token file and the terminal sign-in command", () => {
  const form = renderToStaticMarkup(<AuthTokenForm />);
  expect(form).toContain('placeholder="Paste local owner token"');
  expect(form).toContain("secrets/owner-token.bin in your Hobotnica data directory");
  expect(form).toContain(">hobotnica open</code>");
});
