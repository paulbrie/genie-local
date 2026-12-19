Extract the order in this email into JSON that follows the schema below.

The email:

{{email}}

The schema:

```json
{{schema}}
```

Prices are numbers (no currency sign), quantities are integers, the date is YYYY-MM-DD, `urgent` is true only if the email says it is urgent. Answer with the JSON only, nothing else.
