// The light of a project in the "Nova sessão" dialog, as in the prototype.

const COUNT = 34
const LEVEL = 0.79

function noise(seed: number, k: number): number {
  const value = Math.sin(seed * 12.9898 + k * 78.233) * 43758.5453
  return value - Math.floor(value)
}

function smoothNoise(seed: number, x: number): number {
  const i = Math.floor(x)
  const f = x - i
  const u = f * f * (3 - 2 * f)
  return noise(seed, i) * (1 - u) + noise(seed, i + 1) * u
}

/** Takes the color of the text around it. `seed` gives each project its shape. */
export function Ribs({ seed }: { seed: number }) {
  const ribs = Array.from({ length: COUNT }, (_, i) => {
    const x = i / (COUNT - 1)
    const envelope = 0.35 + 0.65 * Math.sin(Math.PI * (x * 0.9 + 0.05))
    const value = LEVEL * envelope * (0.5 + 0.75 * smoothNoise(seed * 3.7 + 2, x * 5))
    return {
      height: `${Math.max(3, Math.min(96, Math.round(value * 100)))}%`,
      opacity: 0.35 + 0.6 * Math.min(1, value + 0.1)
    }
  })
  return (
    <div className="ribs" aria-hidden="true">
      {ribs.map((style, i) => (
        <span key={i} style={style} />
      ))}
    </div>
  )
}
