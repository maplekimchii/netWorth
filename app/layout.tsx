import type { Metadata } from "next";
import { Inter } from "next/font/google";
import {
  Building2, Database, FileText, Inbox, MessageCircle, Network, Plug, Sparkles, Sun, User, UserPlus, Users,
} from "lucide-react";
import { Suspense } from "react";
import { auth } from "@/auth";
import { Assistant } from "@/components/agent";
import { Flash, NavLink, Shortcuts } from "@/components/client";
import { dueCount } from "@/lib/data";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });
const icon = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

export const metadata: Metadata = { title: { default: "netWorth", template: "%s · netWorth" } };
// ponytail: every page reads the session, so routes block on the server instead of streaming a static shell.
export const instant = false;

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const session = await auth();
  const page = <div className="page"><Suspense><Flash /></Suspense>{children}</div>;
  if (!session) {
    return <html lang="en" className={inter.variable}><body><main className="main">{page}</main></body></html>;
  }
  return (
    <html lang="en" className={inter.variable}>
      <body>
        <a className="skip" href="#main">Skip to content</a>
        <Shortcuts />
        <div className="layout">
          <nav className="sidebar" aria-label="Main">
            <div className="brand"><span className="logo" aria-hidden>n</span>netWorth</div>
            <NavLink href="/" count={await dueCount()}><Sun {...icon} />Today</NavLink>
            <NavLink href="/drafts"><Inbox {...icon} />Drafts</NavLink>
            <NavLink href="/contacts"><Users {...icon} />Contacts</NavLink>
            <NavLink href="/companies"><Building2 {...icon} />Companies</NavLink>
            <NavLink href="/graph"><Network {...icon} />Network graph</NavLink>
            <div className="nav-group">Tools</div>
            <NavLink href="/find"><UserPlus {...icon} />Add people</NavLink>
            <NavLink href="/batch"><Sparkles {...icon} />Batch AI</NavLink>
            <div className="nav-group">Setup</div>
            <NavLink href="/templates"><FileText {...icon} />Email templates</NavLink>
            <NavLink href="/profile"><User {...icon} />Profile</NavLink>
            <NavLink href="/data"><Database {...icon} />Data</NavLink>
            <NavLink href="/settings"><Plug {...icon} />Connections</NavLink>
            <div className="nav-group">Ask</div>
            <Assistant><MessageCircle {...icon} />Assistant</Assistant>
            <div className="nav-hint">Press <kbd>?</kbd> for shortcuts</div>
          </nav>
          <main className="main" id="main" tabIndex={-1}>{page}</main>
        </div>
      </body>
    </html>
  );
}
