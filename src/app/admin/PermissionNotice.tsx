import Link from "next/link";

export default function PermissionNotice({
  title = "You do not have access to this page",
  detail = "Your role does not include the permission required for this area. Ask the root admin if you need access.",
}: {
  title?: string;
  detail?: string;
}) {
  return (
    <div className="mx-auto max-w-xl">
      <div className="card card-pad text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-50 text-2xl">🔒</div>
        <h2 className="mt-3 text-lg font-bold text-stone-900">{title}</h2>
        <p className="mt-1 text-sm leading-relaxed text-stone-500">{detail}</p>
        <Link href="/admin" className="btn-secondary mt-4 text-xs">
          Back to dashboard
        </Link>
      </div>
    </div>
  );
}
