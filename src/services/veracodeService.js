const logger = require("../utils/logging");
const { calculateAuthorizationHeader } = require("../utils/util");
const RestUtil = require("../utils/restUtil");

const validateCredentials = async (hostName, veracodeApiId, veracodeApiKey, resourceUri, selfUserUri) => {
    logger.info(`Executing Veracode API to validate credentials for host: ${JSON.stringify(hostName)}`);
    const queryAttribute = '';
    const queryValue = '';
    const urlQueryParams = queryAttribute !== '' ? `?${queryAttribute}=${queryValue}` : '';
    const queryUrl = selfUserUri + urlQueryParams;
    if (resourceUri === "api.veracode.eu") {
        veracodeApiId = veracodeApiId.split('-')[1] || '';
        veracodeApiKey = veracodeApiKey.split('-')[1] || '';
    }
    const headers = {
        Authorization: calculateAuthorizationHeader({ id: veracodeApiId, key: veracodeApiKey, host: resourceUri, url: queryUrl, method: 'GET' }),
        'Content-Type': 'application/json',
    };
  
    const appUrl = `https://${resourceUri}${queryUrl}`;
    try {
        return await RestUtil.get(appUrl, headers);
    } catch (error) {
        logger.error(`Error while executing validating veracode credentials api for the hostName ${JSON.stringify(hostName)}: ${JSON.stringify(error.stack || null)}`);
        return {
            status: 500,
            error: `Error while validating veracode credentials ${error instanceof Error ? error.message : String(error)}`
        }
    }
}

module.exports={
    validateCredentials
}