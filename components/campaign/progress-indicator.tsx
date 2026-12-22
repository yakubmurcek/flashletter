import { cn } from '@/lib/utils'

interface Step {
  number: number
  label: string
}

interface ProgressIndicatorProps {
  currentStep: number
  steps: readonly Step[]
}

export function ProgressIndicator({ currentStep, steps }: ProgressIndicatorProps) {
  return (
    // On a phone only the current step shows its label (screen readers get all) and the connectors shrink, so the three steps fit a phone (checked at 412 px).
    <div className="flex items-center justify-center gap-2 mb-8">
      {steps.map((step, index) => (
        <div
          key={step.number}
          className="flex items-center gap-2"
        >
          <div className="flex items-center gap-2">
            <div
              className={cn(
                'w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium transition-colors',
                currentStep === step.number
                  ? 'bg-primary text-primary-foreground'
                  : currentStep > step.number
                    ? 'bg-primary/20 text-primary'
                    : 'bg-muted text-muted-foreground',
              )}
            >
              {step.number}
            </div>
            <span
              className={cn(
                'text-sm transition-colors',
                currentStep === step.number
                  ? 'font-medium'
                  : 'sr-only sm:not-sr-only text-muted-foreground',
              )}
            >
              {step.label}
            </span>
          </div>
          {index < steps.length - 1 && (
            <div
              className={cn(
                'w-6 sm:w-12 h-px transition-colors',
                currentStep > step.number ? 'bg-primary' : 'bg-border',
              )}
            />
          )}
        </div>
      ))}
    </div>
  )
}
