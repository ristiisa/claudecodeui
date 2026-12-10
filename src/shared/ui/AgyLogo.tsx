type AgyLogoProps = {
  className?: string;
};

/** Used by LLMProviderLogo to mark Antigravity (agy) sessions and settings. */
export default function AgyLogo({ className = 'w-5 h-5' }: AgyLogoProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-label="Antigravity">
      <path
        d="M12 3 3.5 20.5h4.2L12 11.2l4.3 9.3h4.2L12 3Z"
        fill="#4285F4"
      />
      <path d="M9.4 15.2h5.2l1.5 3.2H7.9l1.5-3.2Z" fill="#34A853" />
    </svg>
  );
}
