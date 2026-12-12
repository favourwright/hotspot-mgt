"use client";

import { Blocks, Building2, ChartColumn, CircleAlert, CreditCard, LayoutDashboard, Mail, MessageSquareText, Router, Settings, Tags, Ticket, Users, UsersRound } from "lucide-react";

import { useAuth } from "@/providers/auth-provider";
import { LogoMark } from "@/components/system/logo-mark";
import { TopNav, type NavItem } from "@/components/system/top-nav";
import { LiveRefresh } from "@/components/system/live-refresh";
import { getAvatarUrl } from "@/lib/utils";

export function SuperAdminNav() {
  const { user, logout } = useAuth();

  // The places the day actually gets spent. TopNav's own guidance is
  // to keep this group to about five: past that it stops reading as one
  // object and starts crowding the brand.
  const items: NavItem[] = [
    { label: "Overview", href: "/superadmin", icon: LayoutDashboard, exact: true },
    { label: "Tenants", href: "/superadmin/tenants", icon: Building2 },
    { label: "Users", href: "/superadmin/users", icon: UsersRound },
    { label: "Billing", href: "/superadmin/billing", icon: CreditCard },
    { label: "Reports", href: "/superadmin/reports", icon: ChartColumn },
  ];

  // Set up once and revisited rarely. Same arrangement the customer nav
  // already uses for Help.
  // Plans moved here when Users took its place: plans are configured,
  // accounts are looked up daily.
  const overflow: NavItem[] = [
    { label: "Plans", href: "/superadmin/billing-plans", icon: Tags },
    { label: "Routers", href: "/superadmin/routers", icon: Router },
    { label: "Payment reviews", href: "/superadmin/payment-reviews", icon: CircleAlert },
    { label: "Overflow billing", href: "/superadmin/overflow", icon: Users },
    { label: "Addons", href: "/superadmin/addons", icon: Blocks },
    { label: "Promo codes", href: "/superadmin/coupons", icon: Ticket },
    { label: "Emails", href: "/superadmin/emails", icon: Mail },
    { label: "Docs feedback", href: "/superadmin/docs-feedback", icon: MessageSquareText },
    { label: "Config", href: "/superadmin/config", icon: Settings },
  ];

  return (
    <TopNav
      brand={{
        label: "Super Admin",
        sublabel: "platform",
        href: "/superadmin",
        icon: <LogoMark className="size-11 rounded-xl" />,
      }}
      items={items}
      overflow={overflow}
      user={{
        email: user?.email,
        avatarUrl: getAvatarUrl(user?.uid),
      }}
      onLogout={logout}
      action={<LiveRefresh />}
    />
  );
}
