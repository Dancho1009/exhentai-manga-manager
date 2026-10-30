fetch(`http://127.0.0.1:${process.env.PORT || 8080}/api/v1/healthz`)
  .then(async response => {
    if (!response.ok || (await response.json()).status !== 'ok') process.exit(1)
  })
  .catch(() => process.exit(1))
