import { NextResponse } from "next/server";
import { completeCapyBrowserLogin } from "@/lib/oauth/services/capy.js";

export const dynamic = "force-dynamic";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(title, message, ok) {
  const html = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #0b0b0d; color: #f5f5f7; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { max-width: 440px; padding: 32px; border-radius: 16px; background: #17171a; border: 1px solid #2a2a2f; text-align: center; }
  h1 { font-size: 20px; margin: 0 0 12px; color: ${ok ? "#4ade80" : "#f87171"}; }
  p { font-size: 14px; line-height: 1.5; color: #a1a1aa; margin: 0 0 20px; word-break: break-word; }
  a { color: #60a5fa; font-size: 14px; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <a href="/dashboard/providers/capy">Kembali ke dashboard</a>
  </div>
  <script>${ok ? "setTimeout(function () { window.close(); }, 1200);" : ""}</script>
</body>
</html>`;
  return new NextResponse(html, {
    status: ok ? 200 : 500,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * GET /api/oauth/capy/callback
 *
 * Clerk redirects the browser tab here after Google sign-in with
 * __clerk_status + rotating_token_nonce. The pending login is exchanged for a
 * Clerk session and saved as the Capy OAuth connection; the dashboard modal
 * picks the result up by polling GET /api/oauth/capy?signInId=...
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  try {
    await completeCapyBrowserLogin({
      rotatingTokenNonce: searchParams.get("rotating_token_nonce"),
      clerkStatus: searchParams.get("__clerk_status"),
      clerkErrorCode: searchParams.get("__clerk_error_code"),
    });
    return page("Login Capy berhasil", "Koneksi Capy sudah tersimpan. Tab ini bisa ditutup.", true);
  } catch (err) {
    return page("Login Capy gagal", err?.message || String(err), false);
  }
}
