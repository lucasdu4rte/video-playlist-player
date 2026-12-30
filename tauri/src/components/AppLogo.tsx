import logo from "@/assets/logo.png";

export function AppLogo({ className = "size-16" }: { className?: string }) {
  return (
    <img
      src={logo}
      alt=""
      width={128}
      height={128}
      className={className}
    />
  );
}
