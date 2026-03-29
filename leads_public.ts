Deno.serve(async (req) => {
  try {
    const rawBody = await req.text()

    const incomingUrl = new URL(req.url)
    const queryString = incomingUrl.search
    const response = await fetch(
      `https://hpgkgzorzyvwyhqjdbhf.supabase.co/functions/v1/leads_off`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: rawBody,
      }
    )

    const result = await response.text()
    console.log(">>> leads_off response:", result)

    return new Response(result, {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    })

  } catch (error) {
    return new Response(
      JSON.stringify({ error: String(error) }),
      { status: 500 }
    )
  }
})