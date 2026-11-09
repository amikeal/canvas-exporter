using 'main.bicep'

// Copy to main.bicepparam (gitignored values are not secret, but keep env-specific config out of the repo if you prefer).
param canvasBaseUrl = 'https://canvas.example.edu'
param canvasAccountId = '1'
param canvasTermIds = '117'
param googleDomain = 'example.edu'
param harvestSchedule = '0 0 6 * * 0'
param retentionCount = 4
param startsPerMinute = 10
param canvasUseOAuth = true
// Gradebook CSVs are student records (FERPA); read the README before enabling.
param gradesEnabled = false
