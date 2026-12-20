"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrowseIcon, HomeIcon, LibraryIcon, SearchIcon } from "@/components/icons";
import { tap } from "@/lib/haptics";

const items = [
  { href: "/", label: "Home", icon: HomeIcon },
  { href: "/browse", label: "Browse", icon: BrowseIcon },
  { href: "/search", label: "Search", icon: SearchIcon },
  { href: "/library", label: "Library", icon: LibraryIcon },
];

/** Height of the floating tab bar, shared with the mini player and page spacer. */
export const TAB_BAR_SPACE = "calc(env(safe-area-inset-bottom) + 5rem)";

export function BottomNav() {
  const pathname = usePathname();
  // The full player owns the whole screen; back returns to the tabs.
  if (pathname.startsWith("/now-playing")) return null;

  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-20 px-3 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] lg:hidden"
    >
      <div className="nm-tabbar nm-raised mx-auto flex h-16 max-w-md items-center gap-1 p-1.5">
        {items.map(({ href, label, icon: Icon }) => {
          const active = href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(href + "/");
          return (
            <Link
              key={href}
              href={href}
              onClick={() => tap()}
              aria-current={active ? "page" : undefined}
              className="nm-tab flex h-full flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium"
            >
              <Icon className="size-5" />
              <span>{label}</span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
