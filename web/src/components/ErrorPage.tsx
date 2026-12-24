import { Errored, type ParentProps } from 'solid-js'

// After an uncaught error, Solid ignores every later update. Without this page, the last screen would
// stay up and still say "live".
export default function ErrorPage(props: ParentProps) {
  return (
    <Errored
      fallback={(err) => {
        console.error(err())
        return (
          <div class="error-page" role="alert">
            <p>kd hit an error and stopped. Your cluster is not affected.</p>
            <button onClick={() => location.reload()}>Reload</button>
          </div>
        )
      }}
    >
      {props.children}
    </Errored>
  )
}
