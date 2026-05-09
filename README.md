# Reform Document Extraction Portal

I built the first version during the assessment window, and kept it as the first commit so it’s easy to see what was submitted initially. Later that evening, I spent more time on it because I was curious how I could make it feel closer to a real product. The latest version adds PDF viewing, confidence review, editable fields, line item review, and reviewed JSON export. 

## Features

- Upload and preview PDFs
- Extract fields from bills of lading and commercial invoices
- Extract line items
- Show confidence scores and warnings
- Edit extracted fields before export
- Highlight extracted values on the PDF when coordinates are available
- Export reviewed JSON

## Running the Project

### Backend
```
cd server
npm install
```
Create server/.env:

AWS_REGION=your-region

AWS_ACCESS_KEY_ID=your-access-key

AWS_SECRET_ACCESS_KEY=your-secret-key

S3_BUCKET=your-s3-bucket

PORT=4000

Start the backend:
```
npm run dev
```
### Frontend

In another terminal:
```
cd client
npm install
npm run dev
```
The frontend expects the backend to run at:

http://localhost:4000

### Design

The backend uploads the PDF to S3 and runs AWS Textract. Textract gives OCR text, tables, forms, query answers, confidence scores, and bounding boxes.

The backend normalizes that into the required schema:

- bill of lading number
- invoice number
- shipper name/address
- consignee name/address
- line items
- total value of goods

The frontend is a review workspace. I made this choice because document extraction is not always perfect. Instead of pretending the first extraction is final, the app lets the user review, correct, and export the final JSON.

### Assumptions
PDFs are under five pages.
Documents are freight/logistics related.
Some fields may be missing depending on document type.
Bills of lading may not have invoice numbers or total values.
Some reconstructed line items may not have exact highlight boxes.

### Test Outputs

Sample extraction outputs are included in:

test_outputs/

These were generated from the provided PDFs using the /api/extract endpoint.

### Limitations
Shipper and consignee addresses are the hardest fields because documents often include banks, notify parties, forwarders, and boilerplate nearby.
Some new layouts may need more parser rules.
The app does not currently save reviewed outputs or corrections to a database.
The backend is mostly in one file for speed. I would split it into services/parsers before production.

### Improvements With More Time

If I had more time, I would:

Train AWS Textract Adapters on reviewed customer documents.
Save human corrections and use them as training data.
Add async job processing instead of waiting on Textract in the request.
Add a database for documents, results, reviewed JSON, and audit history.
Add authentication and user roles.
Split the backend into smaller modules.

### Ideal Production Architecture

The main production idea is the feedback loop, every human correction should help improve future extraction.

### System Design

I added a rough production architecture diagram too (system_design.png). I’ve been getting more into system design recently, so I couldn’t resist thinking through how this would scale as a real workflow.

### Viewing the Original Submission

The original version is preserved in the commit history.



To see the commits:
```
git log --oneline --reverse
```
The first commit is the original submitted version. To view it locally:
```
git checkout <original-commit-hash>
```
To return to the latest version:
```
git checkout main
```
To compare the original version with the current version:
```
git diff <original-commit-hash>..main
```
