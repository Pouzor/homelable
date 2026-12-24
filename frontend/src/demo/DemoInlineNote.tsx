import { DEMO_LINKS, getDemoFeature, type DemoFeatureKey } from './features'

/**
 * The same explanation inside a modal that is already open, where a second
 * dialog on top would get in the way.
 */
export function DemoInlineNote({ features }: { features: DemoFeatureKey[] }) {
  return (
    <div className="space-y-3 rounded-md border border-primary/30 bg-primary/10 p-3" data-testid="demo-inline-note">
      {features.map((key) => {
        const feature = getDemoFeature(key)
        return (
          <div key={key} className="space-y-0.5">
            <p className="text-xs font-medium text-foreground">{feature.title}</p>
            <p className="text-[11px] leading-snug text-muted-foreground">{feature.description}</p>
          </div>
        )
      })}
      <p className="text-[11px] text-foreground">
        Not available in the live demo.{' '}
        <a href={DEMO_LINKS.install} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
          Install Homelable
        </a>{' '}
        to use {features.length > 1 ? 'them' : 'it'}.
      </p>
    </div>
  )
}
