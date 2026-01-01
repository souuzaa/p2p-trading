export type HelloPayload = {
  nodeId: string;
  time: number;
  nonce: string;
  identityPub: string;
  ecdhPub: JsonWebKey;
};

export type HelloMessage = {
  type: "hello";
  payload: HelloPayload;
  signature: string;
};

export type SecureEnvelope = {
  type: "secure";
  kind: string;
  payload: {
    iv: string;
    data: string;
  };
};

export type OrderSide = "buy" | "sell";

export type Order = {
  id: string;
  side: OrderSide;
  asset: string;
  price: number;
  amount: number;
  nodeId: string;
  timestamp: number;
};

export type OrderMessage = {
  type: "order";
  order: Order;
  signature: string;
  publicKey: string;
};

export type CancelMessage = {
  type: "cancel";
  orderId: string;
  signature: string;
  publicKey: string;
};

export type TradeOffer = {
  id: string;
  orderId: string;
  counterparty: string;
  price: number;
  amount: number;
  timestamp: number;
};

export type TradeOfferMessage = {
  type: "trade_offer";
  offer: TradeOffer;
  signature: string;
  publicKey: string;
};

export type TradeAcceptMessage = {
  type: "trade_accept";
  offerId: string;
  signature: string;
  publicKey: string;
};

export type TradeCompleteMessage = {
  type: "trade_complete";
  offerId: string;
  txId: string;
  signature: string;
  publicKey: string;
};

export type PeerListMessage = {
  type: "peer_list";
  peers: string[];
  signature: string;
  publicKey: string;
};

export type WireMessage =
  | HelloMessage
  | SecureEnvelope
  | OrderMessage
  | CancelMessage
  | TradeOfferMessage
  | TradeAcceptMessage
  | TradeCompleteMessage
  | PeerListMessage;
