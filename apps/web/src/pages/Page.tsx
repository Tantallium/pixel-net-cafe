import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function Page({ title, icon: Icon, actions, children }: {
  title: string; icon: LucideIcon; actions?: ReactNode; children: ReactNode;
}) {
  return <main className="management"><div className="management-inner">
    <header className="management-head"><div className="page-icon"><Icon size={23} /></div><h1>{title}</h1>{actions}</header>
    {children}
  </div></main>;
}
