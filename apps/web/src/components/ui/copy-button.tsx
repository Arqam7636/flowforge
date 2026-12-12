import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from './button';

export function CopyButton({
  value,
  label = 'Copy',
  size = 'icon-sm',
}: {
  value: string;
  label?: string;
  size?: 'icon-sm' | 'sm';
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Copying is blocked by the browser. Select the text and copy it manually.');
    }
  };
  return (
    <Button variant="ghost" size={size} onClick={copy} aria-label={label}>
      {copied ? <Check className="text-success" /> : <Copy />}
      {size === 'sm' ? (copied ? 'Copied' : label) : null}
    </Button>
  );
}
