import { BarChart3, Gift, Home, User } from 'lucide-react';
import { WebAppTab } from '../../types/webapp';

interface FloatingBubbleNavProps {
  activeTab: WebAppTab;
  onChange: (tab: WebAppTab) => void;
}

const NAV_ITEMS: { id: WebAppTab; label: string; icon: typeof Home }[] = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'giveaways', label: 'Giveaways', icon: Gift },
  { id: 'stats', label: 'Stats', icon: BarChart3 },
  { id: 'profile', label: 'Profile', icon: User },
];

export default function FloatingBubbleNav({ activeTab, onChange }: FloatingBubbleNavProps) {
  const activeIdx = Math.max(
    0,
    NAV_ITEMS.findIndex((item) => item.id === activeTab)
  );

  return (
    <div className="fixed bottom-[max(16px,env(safe-area-inset-bottom))] left-0 right-0 z-40 px-4 pointer-events-none">
      <nav
        aria-label="Primary navigation"
        className="pointer-events-auto relative mx-auto max-w-[440px] h-[68px] rounded-[30px] glass-nav grid grid-cols-4 items-center px-2"
      >
        {/* Sliding elevated crimson bubble indicator matching the reference screenshots */}
        <div
          aria-hidden="true"
          className="absolute top-0 left-2 right-2 h-full pointer-events-none"
          style={{ width: 'calc(100% - 16px)' }}
        >
          <div
            className="bubble-spring h-full w-1/4 flex items-start justify-center"
            style={{ transform: `translateX(${activeIdx * 100}%)` }}
          >
            <div className="w-[54px] h-[54px] -mt-[18px] rounded-full nav-bubble-active" />
          </div>
        </div>

        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = item.id === activeTab;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChange(item.id)}
              aria-label={item.label}
              aria-current={isActive ? 'page' : undefined}
              className="relative z-10 h-full min-h-[44px] flex flex-col items-center justify-end pb-2.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 rounded-2xl"
            >
              <span
                className={`bubble-spring absolute left-1/2 -translate-x-1/2 flex items-center justify-center ${
                  isActive
                    ? 'top-[-2px] text-white scale-105'
                    : 'top-[14px] text-white/60 hover:text-white'
                }`}
              >
                <Icon className="w-[21px] h-[21px]" strokeWidth={isActive ? 2.25 : 1.85} />
              </span>
              <span
                className={`text-[10.5px] font-medium tracking-wide whitespace-nowrap transition-colors duration-150 ${
                  isActive ? 'text-white' : 'text-white/55'
                }`}
              >
                {item.label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
