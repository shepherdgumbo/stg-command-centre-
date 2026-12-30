# Deploy STG Agentic Ops to AWS

This deploys the backend into your AWS account. It does not deploy or change the existing STG Command Centre website.

## Before deploying

1. Sign in to the AWS account you intend to use.
2. Open **Billing and Cost Management → Budgets** and create a small monthly cost alert. Bedrock model inference is paid per token, and the other AWS services can also incur charges.
3. Confirm that you are comfortable with Amazon Bedrock **global** inference. The default model can route prompts to supported AWS Regions worldwide, not only Cape Town.
4. In Amazon Bedrock in the Cape Town region, review the model's access / Marketplace terms and activate access if AWS requires it.

## Deploy from AWS CloudShell

Use CloudShell in the AWS Console. It runs in your AWS account and avoids installing tools on your Android phone.

1. Open CloudShell and run:

~~~bash
aws sts get-caller-identity
~~~

This should show the AWS account you are signed in to. Do not continue if it is the wrong account.

2. Clone the Command Centre repository and open the new folder:

~~~bash
git clone https://github.com/shepherdgumbo/stg-command-centre-.git
cd stg-command-centre-
git checkout feature/aws-agentic-ops
cd aws-agentic-ops
~~~

3. Build and deploy:

~~~bash
sam build
sam deploy --guided --region af-south-1
~~~

Use these values when asked:

- Stack name: `stg-agentic-ops`
- AWS Region: `af-south-1`
- BedrockModelId: `global.anthropic.claude-haiku-5-5`
- NotificationEmail: leave blank for now, or enter an email address that you control.
- Confirm changes before deploy: yes
- Allow SAM to create the required IAM roles: yes
- Save settings to a SAM configuration file: yes

If the CLI reports that the model is not enabled or Marketplace terms are not accepted, stop and finish the model access step in the Bedrock console. Do not repeatedly redeploy.

## Get the API URL and key

After deployment, the command prints the CloudFormation outputs. Copy the `AgentApiUrl` value.

SAM creates an API key and usage plan for this API. In AWS Console:

1. Open **API Gateway → API Keys** in **Africa (Cape Town)**.
2. Find the key created for the `stg-agentic-ops` stack.
3. Reveal and copy its value. Keep it private. Never add it to GitHub or browser JavaScript.

The usage plan has a target of 1,000 requests/month and 1 request/second (burst 3). These are throttling/quota controls, not a guaranteed spending cap. AWS Budgets are still needed.

## Test the API

From CloudShell, replace the two placeholders with the API URL and API key copied from AWS:

~~~bash
curl -sS -X POST "PASTE_AGENT_API_URL/agent" \
  -H "content-type: application/json" \
  -H "x-api-key: PASTE_PRIVATE_API_KEY" \
  -d '{"message":"Check the public status of ZesaTracker and ZimMarket. Tell me what the result proves and what it does not prove."}'
~~~

A successful response contains `ok: true`, an `answer`, a `sessionId`, and the tools used. Use the returned `sessionId` in later requests to continue the same conversation.

For a second request, send JSON like this to the same `/agent` endpoint:

~~~json
{
  "message": "Create a task to manually test seller registration in ZimMarket.",
  "sessionId": "PASTE_SESSION_ID"
}
~~~

## Optional email notifications

If you supplied `NotificationEmail`, AWS SNS sends a confirmation email. Open that email and confirm the subscription. Notifications will not reach the address before confirmation.

The agent only queues a notification when you explicitly ask it to notify someone.

## What is not connected yet

This release does not use GitHub or Vercel credentials and cannot push code, create deployments, change project settings, read private repository contents, or inspect private Actions workflows. Its six project checks use only the public website URLs in the allowlist. The current Command Centre dashboard remains as it was.

For a browser-based multi-user assistant, add Cognito sign-in and a protected front-end proxy before placing this API behind the website. Do not expose the API key to the browser.
