import type { Metadata } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Lockstep",
  description: "A real-time collaborative code editor",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Never built ahead of time: a page's scripts need the nonce of the response they're in.
  await connection();
  return (
    <html lang="en">
      <body className="min-h-dvh bg-white text-neutral-900 antialiased dark:bg-neutral-950 dark:text-neutral-100">
        {children}
      </body>
    </html>
  );
}
