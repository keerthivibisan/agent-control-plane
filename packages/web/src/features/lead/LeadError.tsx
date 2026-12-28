import { Details } from '../../components/Details';
import { ErrorNotice } from '../../components/ErrorNotice';
import { AlertIcon } from '../../components/icons';
import type { ApiError } from '../../lib/api';
import { alertClass } from '../control/bits';
import { leadRefusal } from './lead-actions';

/** A refused or failed change in plain words, with the raw error under Technical details. */
export function LeadError({
  error,
  fallback,
  testId = 'lead-error',
}: {
  error: ApiError;
  fallback: string;
  testId?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5" data-testid={testId}>
      <p role="alert" className={alertClass}>
        <AlertIcon size={16} className="mt-0.5 shrink-0" />
        <span className="min-w-0">{leadRefusal(error, fallback)}</span>
      </p>
      <Details>
        <ErrorNotice error={error} />
      </Details>
    </div>
  );
}
