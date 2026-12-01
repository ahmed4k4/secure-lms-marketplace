/** Re-mounts on every navigation, giving each page a short, calm fade-and-rise entrance (disabled for reduced motion). */
export default function Template({ children }: { children: React.ReactNode }) {
  return <div className="page-enter">{children}</div>;
}
